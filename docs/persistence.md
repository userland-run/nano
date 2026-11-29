# Persistence

The VFS is in memory: a reload starts from an empty tree. To keep a directory across
reloads, persist it:

```js
const vm = await NanoVM.create({ wasm });
const home = await vm.persist("/home/user");    // or kernel.vfs.persist(path)
// … the guest, nodert and wasm apps read and write /home/user as usual …
await home.flush();                             // optional: make the latest change durable now
```

`persist(path)` loads the saved copy of `path`, if there is one, into the tree. From then on
it writes the directory back after changes. The directory stays an ordinary part of the
shared VFS, so every tier sees it and every file operation on it stays synchronous. Only the
copy in storage lags behind.

## Options

| Option | Default | |
|---|---|---|
| `root` | `navigator.storage.getDirectory()` | where to store: the Origin Private File System, or any object with the `FileSystemDirectoryHandle` surface |
| `key` | `"nano" + path` | the storage directory under `root` (`"a/b"` nests) |
| `debounceMs` | 250 | how long the tree must be quiet before a write |
| `onError(e)` | a console warning | hears about a failed background write, which is retried every second |

The handle has `loaded` (whether a saved copy was found), `generation` (the newest stored
image), `flush()` (resolves once the latest change is stored) and `close()` (flush, then
stop persisting; the directory stays in the VFS).

## How it's stored

Each write stores the whole directory as one image: metadata as JSON, then the file data.
Modes, times, symlinks and hardlinks inside the directory are kept. A hardlink to a file
outside it is stored as a copy. Images alternate between two files (`a.img`, `b.img`),
each with a generation number and a CRC-32, and a load takes the newest one that checks
out. A crash or a torn write loses at most the changes since the last write, never the
last good copy.

A write is proportional to the size of the directory, so persist project trees and home
directories (megabytes), not large datasets.

## Where it works

OPFS needs a secure context (https, or localhost). Chrome, Firefox and Safari have it in a
normal window. Safari refuses it in Private Browsing, and `persist()` then fails with
`ENOSYS` while the VFS keeps working in memory. Under Node there's no OPFS: pass a `root`
of your own. `kernel/test/test_persist.mjs` has an in-memory one.

Snapshots (`vm.snapshot()`) are separate: they capture the whole machine, including the
persisted directory as it is in memory. Restoring one counts as a change, so the restored
directory is written back.
