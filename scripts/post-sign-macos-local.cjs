const path = require('path');
const { execFileSync } = require('child_process');
const { signAsync } = require('@electron/osx-sign');

// macOS remembers privacy grants (removable-drive access, microphone) against the app's
// designated requirement. An ad-hoc signature's requirement is the bundle hash, which changes
// on every repack, so the prompts came back after each update. A real certificate gives a
// requirement of bundle id + certificate, which stays the same across repacks.
function signingIdentity() {
  if (process.env.SEENS_SIGN_IDENTITY) return process.env.SEENS_SIGN_IDENTITY;
  try {
    const out = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
    const found = out.split('\n').find(line => /"(Developer ID Application|Apple Development|Mac Developer)[^"]*"/.test(line) && !/EXPIRED|REVOKED/.test(line));
    return found?.match(/\b([0-9A-F]{40})\b/)?.[1] ?? '-';
  } catch { return '-'; }
}

async function main() {
  const appPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(__dirname, '..', 'dist', 'mac-arm64', 'Seens Radio.app');
  const mainEntitlements = path.resolve(__dirname, '..', 'build', 'entitlements.mac.plist');
  const inheritEntitlements = path.resolve(__dirname, '..', 'build', 'entitlements.mac.inherit.plist');

  const identity = signingIdentity();
  await signAsync({
    app: appPath,
    platform: 'darwin',
    identity,
    identityValidation: false,
    preAutoEntitlements: false,
    optionsForFile: (filePath) => {
      if (path.resolve(filePath) === appPath) {
        return { entitlements: mainEntitlements };
      }

      if (filePath.endsWith('.app')) {
        return { entitlements: inheritEntitlements };
      }

      return null;
    },
  });

  console.log(`[mac-local] Signed ${appPath} with ${identity === '-' ? 'an ad-hoc signature (privacy prompts return after each update)' : 'a stable identity (privacy grants persist across updates)'}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
