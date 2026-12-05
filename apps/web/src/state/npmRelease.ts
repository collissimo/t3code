import { useAtomValue } from "@effect/atom-react";
import { type ServerConfig, ServerNpmReleaseError } from "@t3tools/contracts";
import { IS_FORK_RELEASE_BUILD, cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import { APP_VERSION } from "~/branding";
import { followsStableReleases } from "~/versionSkew";
import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

const isServerNpmReleaseError = Schema.is(ServerNpmReleaseError);

function unsupportedLookup(config: ServerConfig | null): ServerNpmReleaseError | null {
  if (config === null) {
    return new ServerNpmReleaseError({
      reason: m(msg("Connect to this server to check releases.")),
    });
  }
  return config.environment.capabilities.npmReleaseLookup === true
    ? null
    : new ServerNpmReleaseError({
        reason: m(
          msg("This server does not support registry lookups. Update it before switching tracks."),
        ),
      });
}

export function npmReleaseFailureMessage(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = m,
): string {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return isServerNpmReleaseError(error)
    ? error.message
    : resolve(
        msg(
          "Could not check this environment's npm registry. Check the connection and registry settings.",
        ),
      );
}

export const npmReleaseAtom = Atom.family((spec: string) =>
  Atom.make((get) => {
    const primary = get(primaryEnvironmentIdAtom);
    // With the desktop's local server turned off there is no primary, so a connected server answers.
    const candidates =
      primary === null ? get(environmentSummaries.connectedEnvironmentIdsAtom) : [primary];
    const environmentId =
      candidates.find(
        (id) => unsupportedLookup(get(serverEnvironment.configValueAtom(id))) === null,
      ) ?? candidates[0];
    if (environmentId === undefined) {
      return Effect.fail(
        new ServerNpmReleaseError({ reason: m(msg("Connect to a server to check releases.")) }),
      );
    }
    const unsupported = unsupportedLookup(get(serverEnvironment.configValueAtom(environmentId)));
    if (unsupported !== null) return Effect.fail(unsupported);
    return get
      .result(serverEnvironment.npmRelease({ environmentId, input: { spec } }))
      .pipe(
        Effect.map((release) =>
          release === null
            ? null
            : { version: release.version, databaseMigration: release.databaseMigration },
        ),
      );
  }).pipe(Atom.withLabel(`npm-release:${spec}`)),
);

/** The newest stable release, looked up only while this client is off stable and a server that
 * follows stable releases is connected. Null when unknown. */
const stableServerReleaseAtom = Atom.make((get) => {
  if (IS_FORK_RELEASE_BUILD || cliReleaseChannelOf(APP_VERSION) === "stable") return null;
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  if (!connected.some((id) => followsStableReleases(get(serverEnvironment.configValueAtom(id))))) {
    return null;
  }
  const release = get(npmReleaseAtom("latest"));
  return AsyncResult.isSuccess(release) ? (release.value?.version ?? null) : null;
}).pipe(Atom.withLabel("stable-server-release"));

export function useStableServerRelease(): string | null {
  return useAtomValue(stableServerReleaseAtom);
}
