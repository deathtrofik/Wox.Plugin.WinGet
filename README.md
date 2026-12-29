# WinGet for Wox

Search, install and update Windows applications without leaving [Wox](https://www.woxlauncher.com/). Powered by [Windows Package Manager (WinGet)](https://learn.microsoft.com/windows/package-manager/winget/).

![Searching WinGet packages in Wox](images/screenshot.png)

## Features

- Search the WinGet catalog and install applications.
- Browse installed packages and see which have updates available.
- Update individual packages or upgrade all eligible packages after confirmation.
- Export a package list to the clipboard and import a WinGet JSON list after validation.
- Keep an eye on installed packages and updates with the configurable homepage widget.
- Use Wox's action panel to view details, uninstall, repair, pin or download supported packages.
- English and Russian interfaces follow the Wox language setting.

## Requirements

- Windows 10 or 11 with a working `winget` installation (Microsoft App Installer).
- Wox 2.5.3 or later with its Node.js 20+ plugin runtime enabled.
- Internet access for package searches and downloads.

This Node.js plugin runs outside the Wox WebAssembly sandbox and runs WinGet with the current user's permissions. Some installers may request administrator approval or need interaction that WinGet's non-interactive mode cannot provide.

## Commands

Type `winget` to see the command menu. The installed and updates entries show the available-update count after a background check.

| Command | Description |
| --- | --- |
| `winget search <name>` | Search the WinGet community source and install a package. |
| `winget installed [filter]` | Browse installed applications and upgrade supported packages. |
| `winget updates [filter]` | Browse available updates and upgrade a package. |
| `winget upgrade-all` | Upgrade eligible packages after confirmation. |
| `winget export` | Copy the WinGet package list to the clipboard as JSON. |
| `winget import` | Paste a WinGet JSON package list into a separate window, validate it and confirm installation. |

Open the action panel on a package for available actions, including loading its details, uninstalling, repairing, pinning and downloading its installer. Actions depend on the package and source. Uninstallation requires confirmation.

The plugin passes WinGet's flags to accept package and source agreements for supported install, upgrade and import operations. Review package and source terms before using these actions. WinGet manages the installation of package dependencies.

## Homepage widget

Add **WinGet status** in Wox Settings → General → Start page, or search for `widgets`. The widget displays installed-package and available-update counts. Select a row to open the corresponding list. The refresh interval is configurable in the plugin settings and defaults to one hour while the widget is active.

## Privacy and limitations

WinGet contacts its configured sources and package download hosts. Export places a list of installed packages on the clipboard, which may be visible to clipboard history or other applications. Import and export use temporary files because WinGet operates on files; the plugin removes them after the operation.

Search currently uses only the `winget` source. The lists and widget depend on WinGet's console output; unusual table formats, wide characters and truncated identifiers can cause missing or inaccurate results. Details are loaded on demand, and package-specific icons are not currently available.

If WinGet cannot be launched, the plugin offers links to Microsoft's App Installer and troubleshooting guidance. If Wox does not recognize a newly installed Node.js runtime, refresh it in Wox runtime settings.

## Development

The source is written in TypeScript and uses the official Wox Node.js plugin template and SDK. Development requires Node.js 20+, pnpm and Make. Install the development dependencies with `pnpm install --frozen-lockfile`, then run `make build` or `make package`. The packaged plugin does not need a separate npm install.

Run `pnpm exec tsc --noEmit` and `pnpm exec eslint src` to check the source. WinGet operations should also be checked in Wox on Windows.
