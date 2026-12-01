import { execFileSync } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { access, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import upstreamAfterPack from '../tools/afterPack.js';

const NODE_INCLUDE_ENV = 'SP_MAC_KEYCHAIN_NODE_INCLUDE_DIR';
const MODULE_NAME = 'assistant-keychain.node';
const NATIVE_SOURCE = join(import.meta.dirname, 'native', 'mac-keychain.mm');

const findNodeInclude = async () => {
  const override = process.env[NODE_INCLUDE_ENV];
  if (override !== undefined && !isAbsolute(override)) {
    throw new Error(`[fork afterPack] ${NODE_INCLUDE_ENV} must be an absolute path`);
  }

  const candidates =
    override === undefined
      ? [
          join(dirname(realpathSync(process.execPath)), '..', 'include', 'node'),
          '/opt/homebrew/include/node',
        ]
      : [override];

  for (const directory of candidates) {
    const header = join(directory, 'node_api.h');
    try {
      await access(header, constants.R_OK);
      if ((await stat(header)).isFile()) return directory;
    } catch {
      // Try the next installation; an explicit override is the sole candidate.
    }
  }

  throw new Error(
    `[fork afterPack] Cannot find readable node_api.h in ${candidates.join(', ')}. ` +
      `Set ${NODE_INCLUDE_ENV} to the absolute directory containing the Node headers.`,
  );
};

/** @param {string[]} args */
const runXcrun = (args) => {
  try {
    execFileSync('xcrun', ['--sdk', 'macosx', ...args], { stdio: 'inherit' });
  } catch (error) {
    throw new Error(
      `[fork afterPack] Could not build ${MODULE_NAME} with xcrun ${args[0]}. Check the active macOS SDK and compiler diagnostics.`,
      { cause: error },
    );
  }
};

/** @param {import('app-builder-lib').AfterPackContext} context */
export default async function afterPack(context) {
  await upstreamAfterPack(context);
  if (
    context.electronPlatformName !== 'darwin' &&
    context.electronPlatformName !== 'mas'
  ) {
    return;
  }

  const include = await findNodeInclude();
  const resources = join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents',
    'Resources',
  );
  const temp = await mkdtemp(join(context.appOutDir, '.assistant-keychain-'));
  try {
    const slices = ['arm64', 'x86_64'].map((arch) => {
      const slice = join(temp, `${arch}.node`);
      runXcrun([
        'clang++',
        '-arch',
        arch,
        '-mmacosx-version-min=13.0',
        '-std=c++17',
        '-fobjc-arc',
        '-fvisibility=hidden',
        '-bundle',
        '-Wl,-undefined,dynamic_lookup',
        '-Wl,-x',
        '-I',
        include,
        '-framework',
        'Foundation',
        '-framework',
        'Security',
        '-framework',
        'LocalAuthentication',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-Wno-deprecated-declarations',
        '-Wno-missing-field-initializers',
        NATIVE_SOURCE,
        '-o',
        slice,
      ]);
      return slice;
    });
    // Both preliminary apps and the merged app can enter afterPack in a universal build.
    const universal = join(temp, MODULE_NAME);
    runXcrun(['lipo', '-create', ...slices, '-output', universal]);
    await rename(universal, join(resources, MODULE_NAME));
    console.log(`[fork afterPack] Installed ${MODULE_NAME} (arm64 and x86_64)`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
