import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const gettingStarted = readFileSync(
  'agent_docs/2026-03-05-getting-started.md',
  'utf8',
);
const installationGuide = readFileSync(
  'agent_docs/2026-03-05-installation-guide.md',
  'utf8',
);

describe('install guides', () => {
  it('rejects obsolete installer instructions in both guides', () => {
    for (const guide of [gettingStarted, installationGuide]) {
      for (const obsolete of ['Right-click', 'Control-click', 'Defender']) {
        expect(guide).not.toContain(obsolete);
      }
    }
  });

  it('explains the macOS open-once approval path', () => {
    expect(gettingStarted).toContain('When macOS says it could not verify the app, click **Done**.');
    expect(gettingStarted).toContain('**System Settings → Privacy & Security**');
    expect(gettingStarted).toContain('**Open Anyway**');
    expect(gettingStarted).toContain('enter your Mac login password.');
    expect(gettingStarted).toContain('The button stays there for about an hour after you try to open the app.');
    expect(gettingStarted).toContain('| App won\'t open (macOS) | Open it once, then System Settings → Privacy & Security → Open Anyway |');
    expect(installationGuide).toContain('Open the app once, then System Settings → Privacy & Security → Open Anyway, and confirm with your login password.');
  });

  it('explains the Windows SmartScreen approval path', () => {
    expect(gettingStarted).toContain('**If Windows says "Windows protected your PC":**');
    expect(gettingStarted).toContain('Click **More info**, then **Run anyway**.');
    expect(gettingStarted).toContain('| App won\'t open (Windows) | On the SmartScreen warning, click "More info" → "Run anyway" |');
    expect(installationGuide).toContain('**Windows SmartScreen:** Click "More info" → "Run anyway" on the SmartScreen warning.');
  });

  it('links releases and uses version placeholders for Linux downloads', () => {
    expect(gettingStarted).toContain('Download the installer for your platform from the [Releases page](https://github.com/elegantelefant/rumble/releases).');
    expect(gettingStarted).not.toContain('link you were sent');
    expect(gettingStarted).not.toContain('_0.1.0_');
    expect(gettingStarted).toContain('sudo dpkg -i Elefant.-.Rumble_<version>_amd64.deb');
    expect(gettingStarted).toContain('chmod +x Elefant.-.Rumble_<version>_amd64.AppImage');
    expect(gettingStarted).toContain('./Elefant.-.Rumble_<version>_amd64.AppImage');
    expect(gettingStarted).toContain('(<version> is the number on the release you downloaded.)');
  });
});
