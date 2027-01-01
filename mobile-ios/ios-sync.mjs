import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import './build.mjs';

const root = new URL('.', import.meta.url);
const cli = fileURLToPath(new URL('node_modules/@capacitor/cli/bin/capacitor', root));
const synced = spawnSync(process.execPath, [cli, 'sync', 'ios'], { cwd: fileURLToPath(root), stdio: 'inherit', windowsHide: true });
if (synced.error) throw synced.error;
if (synced.status !== 0) process.exit(synced.status || 1);

const plistPath = new URL('ios/App/App/Info.plist', root);
const delegatePath = new URL('ios/App/App/AppDelegate.swift', root);
const [plist, delegate] = await Promise.all([readFile(plistPath, 'utf8'), readFile(delegatePath, 'utf8')]);
if (!plist.includes('<key>NSCameraUsageDescription</key>')) {
  const close = plist.lastIndexOf('</dict>');
  if (close < 0) throw new Error('Cannot locate the root Info.plist dictionary.');
  await writeFile(plistPath, plist.slice(0, close)
    + '\t<key>NSCameraUsageDescription</key>\n\t<string>Scan the MESH pairing code on your computer.</string>\n'
    + plist.slice(close));
}
const methods = [
  ['didRegisterForRemoteNotificationsWithDeviceToken', `
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }
`],
  ['didFailToRegisterForRemoteNotificationsWithError', `
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }
`],
];
const missing = methods.filter(([name]) => !delegate.includes(name)).map(([, method]) => method).join('');
if (missing) {
  const close = delegate.lastIndexOf('}');
  if (close < 0) throw new Error('Cannot locate the AppDelegate class body.');
  await writeFile(delegatePath, delegate.slice(0, close) + missing + delegate.slice(close));
}

// Push Notifications entitlement. Xcode switches it to production when the app is archived with distribution signing.
await writeFile(new URL('ios/App/App/App.entitlements', root), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>aps-environment</key>
\t<string>development</string>
</dict>
</plist>
`);
const projectPath = new URL('ios/App/App.xcodeproj/project.pbxproj', root);
const project = await readFile(projectPath, 'utf8');
if (!project.includes('CODE_SIGN_ENTITLEMENTS')) {
  const bundle = 'PRODUCT_BUNDLE_IDENTIFIER = com.aistudio.mobile;';
  if (!project.includes(bundle)) throw new Error('Cannot locate the App target build settings.');
  await writeFile(projectPath, project.replaceAll(bundle, 'CODE_SIGN_ENTITLEMENTS = App/App.entitlements;\n\t\t\t\t' + bundle));
}
