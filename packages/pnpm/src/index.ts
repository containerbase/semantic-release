import { setTimeout } from 'node:timers/promises';

import AggregateError from 'aggregate-error';
import { execa, ExecaError } from 'execa';
import {
  type PrepareContext,
  type PublishContext,
  type VerifyConditionsContext,
} from 'semantic-release';

import getError from './get-error.ts';
import { getChannel } from './util.ts';

type PluginConfig = unknown;

/**
 * Delays before each publish retry, in milliseconds. The Sigstore client bundled with pnpm only
 * retries for a few seconds, an outage of the transparency log lasts longer.
 */
const publishRetryDelays = [60_000, 120_000, 240_000];

/**
 * Transient errors of the Sigstore provenance services and the npm registry, which pnpm reports as
 * `E502` on publish and as `ERR_PNPM_FETCH_502` on the version lookup.
 */
const transientPublishError =
  /TLOG_CREATE_ENTRY_ERROR|CA_CREATE_SIGNING_CERTIFICATE_ERROR|\b(?:E|ERR_PNPM_FETCH_)50[0234]\b/;

/**
 * Check if a failed publish can be retried.
 * @param err The error thrown by the publish command.
 * @returns `true` for a transient error of the provenance services or the registry.
 */
function isTransientPublishError(err: unknown): boolean {
  return err instanceof ExecaError && transientPublishError.test(err.message);
}

/**
 * Verify that the environment and plugin configuration are ready for a semantic-release run. This
 * step is executed during the `verifyConditions` phase.
 *
 * The function delegates the heavy lifting to the local `verify` helper and caches the verification
 * result so that subsequent life-cycle steps can skip running the checks again.
 * @param pluginConfig Plugin configuration object.
 * @param context Semantic-release provided context.
 * @returns Resolves once verification has finished.
 */
export async function verifyConditions(
  _pluginConfig: PluginConfig,
  { cwd = '.', env, stderr, stdout, logger }: VerifyConditionsContext,
): Promise<void> {
  logger.log(`Verifying registry access`);

  const res = await execa(
    'pnpm',
    ['-r', 'publish', '--dry-run', '--tag', 'semantic-release-auth-check', '--no-git-checks'],
    {
      cwd,
      env,
      stdout: ['pipe', stdout],
      stderr: ['pipe', stderr],
      lines: true,
    },
  );

  for (const line of [...res.stdout, ...res.stderr]) {
    if (line.includes('This command requires you to be logged in to ')) {
      throw new AggregateError([getError('EINVALIDNPMAUTH')]);
    }
  }
}

/**
 * Prepare the package for publication. On success the information is cached so that it is not
 * executed again during `publish` when running the single-package plugin flow.
 * @param pluginConfig Plugin configuration object.
 * @param context Semantic-release provided context.
 * @returns Resolves when preparation steps have completed.
 */
export async function prepare(
  _pluginConfig: unknown,
  { cwd = '.', env, stderr, stdout, logger, nextRelease: { version } }: PrepareContext,
): Promise<void> {
  // if (!verified) {
  //     await verify(pluginConfig, context);
  // }

  logger.log('Write version %s to package.json in %s', version, cwd);

  const errors: Error[] = [];

  try {
    // update root `package.json`
    await execa(
      'npm',
      ['version', version, '--no-git-tag-version', '--allow-same-version', '--ignore-scripts'],
      {
        cwd,
        env,
        stdout,
        stderr,
      },
    );
  } catch (err) {
    if (err instanceof AggregateError) {
      errors.push(...err.errors);
    }
    errors.push(err as Error);
  }

  if (errors.length > 0) {
    throw new AggregateError(errors);
  }

  try {
    // update other workspace `package.json`
    await execa(
      'pnpm',
      [
        '-r',
        'exec',
        'npm',
        'version',
        version,
        '--no-git-tag-version',
        '--allow-same-version',
        '--ignore-scripts',
      ],
      {
        cwd,
        env,
        stdout,
        stderr,
      },
    );
  } catch (err) {
    errors.push(err as Error);
  }

  if (errors.length > 0) {
    throw new AggregateError(errors);
  }

  // prepared = true;
}

/**
 * Publish all workspace packages with the next release version. Retries transient errors of the
 * provenance services or the registry: `pnpm -r publish` skips the versions already in the
 * registry, so a retry only publishes the packages that failed.
 * @param pluginConfig Plugin configuration object.
 * @param context Semantic-release provided context.
 * @returns `false`, the published package data isn't returned yet.
 */
export async function publish(
  _pluginConfig: unknown,
  { cwd = '.', env, stderr, stdout, logger, nextRelease: { channel, version } }: PublishContext,
): Promise<unknown> {
  const distributionTag = getChannel(channel);

  logger.log(`Publishing version ${version} to npm registry on dist-tag ${distributionTag}`);

  for (let attempt = 0; ; attempt++) {
    try {
      // the error message contains the piped output, see `isTransientPublishError`
      await execa('pnpm', ['-r', 'publish', '--tag', distributionTag, '--no-git-checks'], {
        cwd,
        env,
        stdout: ['pipe', stdout],
        stderr: ['pipe', stderr],
      });
      break;
    } catch (err) {
      const delay = publishRetryDelays[attempt];
      if (delay === undefined || !isTransientPublishError(err)) {
        throw err;
      }
      logger.warn(`Publishing failed with a transient error, retrying in ${delay / 1000}s`);
      await setTimeout(delay);
    }
  }

  // TODO: return published package data if we've a single package
  // https://github.com/semantic-release/npm/blob/40f26b5ae77170f10773d16157fd420712d2e917/lib/get-release-info.js#L10
  // Don't add version to success message.
  return false;
}
