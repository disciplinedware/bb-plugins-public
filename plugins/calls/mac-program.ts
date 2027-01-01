// The download of Calls for Mac: the build of this folder when there is one, else the file of the release, checked by its hash.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Release { version: string; address: string; sha256: string }
const hash = (file: Uint8Array) => createHash("sha256").update(file).digest("hex");

/** The file is small; a download that takes longer has stopped. */
const DOWNLOAD_MS = 120_000;

/** `built`: what mac/listener/build.sh writes. `folder` keeps the downloaded file, so it is fetched once per version. */
export async function macProgram(built: string, folder: string, release: Release, get: typeof fetch = fetch): Promise<Uint8Array> {
  if (existsSync(built)) return readFileSync(built);
  const kept = join(folder, `Calls-${release.version}.zip`);
  if (existsSync(kept)) {
    const file = readFileSync(kept);
    if (hash(file) === release.sha256) return file;
  }
  const answer = await get(release.address, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!answer.ok) throw new Error(`Calls for Mac ${release.version} could not be downloaded: ${answer.status}`);
  const file = new Uint8Array(await answer.arrayBuffer());
  if (hash(file) !== release.sha256) throw new Error(`the downloaded Calls for Mac ${release.version} is not the released file, so it is not given out`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(`${kept}.part`, file, { mode: 0o600 });
  renameSync(`${kept}.part`, kept);
  return file;
}
