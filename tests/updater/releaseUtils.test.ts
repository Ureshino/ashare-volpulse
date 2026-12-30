import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  isNewerVersion,
  isSafeExternalHttpsUrl,
  parseGitHubRelease,
  parseSemver,
  parseSha256Sums,
  resolvePlatformStrategy,
  selectReleaseAsset,
} from '../../src/main/updater/releaseUtils';

describe('releaseUtils: semver & URL & asset & SHA256SUMS parsing', () => {
  it('parses and compares SemVer versions accurately', () => {
    expect(parseSemver('v0.1.8')?.normalized).toBe('0.1.8');
    expect(parseSemver('0.1.10+build.42')?.normalized).toBe('0.1.10');
    expect(parseSemver('invalid')).toBeNull();

    expect(compareSemver('0.1.10', '0.1.9')).toBe(1);
    expect(compareSemver('v0.1.8', '0.1.8')).toBe(0);
    expect(compareSemver('0.2.0', '0.2.0-beta.1')).toBe(1);
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.10')).toBe(-1);

    expect(isNewerVersion('v0.1.9', '0.1.8')).toBe(true);
    expect(isNewerVersion('v0.1.8', '0.1.8')).toBe(false);
    expect(isNewerVersion('v0.1.7', '0.1.8')).toBe(false);
  });

  it('resolves platform update strategy correctly', () => {
    expect(resolvePlatformStrategy('win32', 'x64')).toBe('win-auto-replace');
    expect(resolvePlatformStrategy('darwin', 'arm64')).toBe('mac-dmg-open');
    expect(resolvePlatformStrategy('darwin', 'x64')).toBe('mac-dmg-open');
    expect(resolvePlatformStrategy('linux', 'x64')).toBe('unsupported');
  });

  it('strictly allows only https:// external URLs', () => {
    expect(isSafeExternalHttpsUrl('https://github.com/LostMoonkin/ashare-volpulse/releases')).toBe(
      true
    );
    expect(isSafeExternalHttpsUrl('http://github.com/test')).toBe(false);
    expect(isSafeExternalHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalHttpsUrl('file:///C:/Windows/System32/calc.exe')).toBe(false);
    expect(isSafeExternalHttpsUrl('')).toBe(false);
  });

  it('parses SHA256SUMS.txt across LF/CRLF and binary marker formats', () => {
    const hashWin = 'A'.repeat(64);
    const hashMac = 'b'.repeat(64);
    const text = [
      '# comment',
      `${hashWin}  ashare-volpulse-0.1.9-win-x64.zip`,
      `${hashMac} *./ashare-volpulse-0.1.9-mac-arm64.dmg`,
      'not-a-valid-line',
    ].join('\r\n');

    const map = parseSha256Sums(text);
    expect(map.get('ashare-volpulse-0.1.9-win-x64.zip')).toBe('a'.repeat(64));
    expect(map.get('ashare-volpulse-0.1.9-mac-arm64.dmg')).toBe('b'.repeat(64));
    expect(map.size).toBe(2);
  });

  it('selects matching Windows/macOS assets and SHA256SUMS.txt while ignoring unsafe URLs', () => {
    const assets = [
      {
        name: 'ashare-volpulse-0.1.9-win-x64.zip',
        browser_download_url:
          'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/ashare-volpulse-0.1.9-win-x64.zip',
        size: 141800000,
      },
      {
        name: 'ashare-volpulse-0.1.9-mac-arm64.dmg',
        browser_download_url:
          'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/ashare-volpulse-0.1.9-mac-arm64.dmg',
        size: 120000000,
      },
      {
        name: 'ashare-volpulse-0.1.9-mac-x64.dmg',
        browser_download_url: 'http://insecure.example.com/mac-x64.dmg',
        size: 120000000,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url:
          'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/SHA256SUMS.txt',
        size: 320,
      },
    ];

    const win = selectReleaseAsset(assets, '0.1.9', 'win32', 'x64');
    expect(win?.name).toBe('ashare-volpulse-0.1.9-win-x64.zip');
    expect(win?.sha256SumsUrl).toContain('SHA256SUMS.txt');

    const macArm = selectReleaseAsset(assets, '0.1.9', 'darwin', 'arm64');
    expect(macArm?.name).toBe('ashare-volpulse-0.1.9-mac-arm64.dmg');

    // http:// non-https download URL must be rejected
    const macX64 = selectReleaseAsset(assets, '0.1.9', 'darwin', 'x64');
    expect(macX64).toBeNull();
  });

  it('ignores draft and prerelease GitHub releases', () => {
    const base = {
      tag_name: 'v0.1.9',
      name: 'v0.1.9',
      body: '## Added\n- Auto update',
      draft: false,
      prerelease: false,
      published_at: '2026-12-01T12:00:00Z',
      html_url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.1.9',
      assets: [
        {
          name: 'ashare-volpulse-0.1.9-win-x64.zip',
          browser_download_url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/ashare-volpulse-0.1.9-win-x64.zip',
          size: 1000,
        },
      ],
    };

    expect(parseGitHubRelease({ ...base, draft: true }, 'win32', 'x64')).toBeNull();
    expect(parseGitHubRelease({ ...base, prerelease: true }, 'win32', 'x64')).toBeNull();
    expect(parseGitHubRelease({ ...base, tag_name: 'v0.1.9-rc.1' }, 'win32', 'x64')).toBeNull();

    const parsed = parseGitHubRelease(base, 'win32', 'x64');
    expect(parsed?.version).toBe('0.1.9');
    expect(parsed?.body).toContain('Auto update');
    expect(parsed?.asset?.name).toBe('ashare-volpulse-0.1.9-win-x64.zip');
  });
});
