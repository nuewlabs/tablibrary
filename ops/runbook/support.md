# Support

## Service and logs

```sh
tablibrary service status
tablibrary service logs
tablibrary service restart
```

For an app install, use `/Applications/TabLibrary.app/Contents/MacOS/tablibrary`
in place of `tablibrary`. Logs are in `~/Library/Logs/TabLibrary/server.log`;
the data directory is `~/Library/Application Support/TabLibrary/`.

On Windows, the data and `server.log` are in `%LOCALAPPDATA%\TabLibrary\`, and the
service is the Task Scheduler task `TabLibrary`. Run `tablibrary service stop`
before replacing or deleting `tablibrary.exe`; Windows keeps a running program
locked.

## macOS app launch

Drag TabLibrary to Applications before opening it. An app running from macOS App
Translocation shows a move-to-Applications alert. Opening the installed app
registers or repairs its LaunchAgent, checks the running service version, and
opens the browser dashboard.

A working CLI service retains its executable path. Stop or uninstall that
service before switching deliberately to the app-managed executable. Do not
delete a working library to resolve an installation problem.

## Port conflicts

The default live port is `8765`. Inspect the process using that port before
stopping anything. Do not terminate another application's service.

Choose another port in TabLibrary's configuration and the extension popup.
Restart the service with the chosen port:

```sh
tablibrary service install --port 8875
tablibrary open --port 8875
```

## Updates and removal

App updates replace TabLibrary in Applications. Open the replacement to apply
the service-version check. On Windows, run `service stop`, update, then run
`service install` and `extension update`. CLI updates use the same installation method as the
original install. The app does not download or apply updates automatically.

```sh
tablibrary service uninstall
```

Service removal keeps SQLite, ordinary notes, and the encrypted vault. Keep
separate verified library and vault backups before intentionally deleting local
data. The user guide describes backup/restore behavior.
