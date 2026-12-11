// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of NanoVM; dual-licensed - see LICENSE.md.
//
// inotify on the kernel VFS. An inotify instance is a pipe read end whose
// buffer holds whole `struct inotify_event` records. So read, blocking,
// O_NONBLOCK, poll / epoll, FIONREAD, dup, fork and close work as for any
// pipe; it has a phantom writer (an empty queue blocks, it isn't EOF) and its
// reads take whole events (EINVAL when the next doesn't fit). The events come
// from the VFS's synchronous tap, whose `detail` says what happened
// (MemFS._notify), and from the host releasing a description opened for
// writing (IN_CLOSE_WRITE). Watches are kept by canonical path, so a watched
// directory that is renamed loses its watch's events. Mixed into
// NanoVM.prototype by nanovm.mjs.

import { FD_TYPE_PIPE, O_NONBLOCK, O_CLOEXEC } from "./vm-constants.mjs";
import { ERRNO } from "../../../kernel/index.mjs";

const IN_MODIFY = 0x2, IN_ATTRIB = 0x4, IN_CLOSE_WRITE = 0x8, IN_MOVED_FROM = 0x40, IN_MOVED_TO = 0x80;
const IN_CREATE = 0x100, IN_DELETE = 0x200, IN_DELETE_SELF = 0x400, IN_MOVE_SELF = 0x800, IN_IGNORED = 0x8000;
const IN_ISDIR = 0x40000000, IN_ONLYDIR = 0x01000000, IN_DONT_FOLLOW = 0x02000000;
const IN_MASK_CREATE = 0x10000000, IN_MASK_ADD = 0x20000000, IN_ONESHOT = 0x80000000;
const IN_ALL_EVENTS = 0xfff;
/** Pipe ids for inotify instances: above any (pid << 16 | n) a guest pipe gets. */
const ID_BASE = 0x7ffe0000;

// A VFS change's detail → [the event a watched parent directory gets, the event
// the watched node itself gets].
const EVENTS = {
  create: [IN_CREATE, 0],
  mkdir: [IN_CREATE | IN_ISDIR, 0],
  delete: [IN_DELETE, IN_DELETE_SELF],
  rmdir: [IN_DELETE | IN_ISDIR, IN_DELETE_SELF],
  "move-from": [IN_MOVED_FROM, IN_MOVE_SELF],
  "move-from-dir": [IN_MOVED_FROM | IN_ISDIR, IN_MOVE_SELF],
  "move-to": [IN_MOVED_TO, 0],
  "move-to-dir": [IN_MOVED_TO | IN_ISDIR, 0],
  modify: [IN_MODIFY, IN_MODIFY],
  attrib: [IN_ATTRIB, IN_ATTRIB],
  "close-write": [IN_CLOSE_WRITE, IN_CLOSE_WRITE],
};

class Inotify {
  /** Whether pipe id `id` is an inotify instance. */
  _inotifyIs(id) {
    return !!this._inotify && this._inotify.has(id);
  }

  /** inotify_init1(flags): a new instance on a new guest fd. */
  _inotifyInit(dv, flags) {
    const gfd = this._fdAlloc(dv);
    if (gfd < 0) return gfd;
    const id = ID_BASE + (this._inotifySeq = (this._inotifySeq || 0) + 1);
    (this._inotify ??= new Map()).set(id, { watches: new Map(), nextWd: 1 });
    if (!this._pipes) this._pipes = new Map();
    this._pipeGet(id); // the event queue
    if (!this._inotifyTapped && this._kernel) {
      this._inotifyTapped = true;
      this._kernel.vfs.tap((path, _kind, detail) => this._inotifyEvent(path, detail));
    }
    this._fdWrite(dv, gfd, FD_TYPE_PIPE, id, 0, (flags & O_NONBLOCK) | (flags & O_CLOEXEC));
    return gfd;
  }

  /** inotify_add_watch on instance `id`: the watch descriptor, or -errno. */
  _inotifyAddWatch(id, path, mask) {
    const ino = this._inotify.get(id);
    if (!(mask & IN_ALL_EVENTS) || ((mask & IN_MASK_ADD) && (mask & IN_MASK_CREATE))) return -ERRNO.EINVAL;
    const node = this._memfs.resolve(path, !(mask & IN_DONT_FOLLOW));
    if (!node) { const a = this._memfs.access(path); return a < 0 ? a : -ERRNO.ENOENT; }
    if ((mask & IN_ONLYDIR) && !node.isDir) return -ERRNO.ENOTDIR;
    const canon = this._memfs._pathOf(node);
    for (const [wd, w] of ino.watches) {
      if (w.path !== canon) continue;
      if (mask & IN_MASK_CREATE) return -ERRNO.EEXIST;
      w.mask = (mask & IN_MASK_ADD) ? (w.mask | mask) >>> 0 : mask >>> 0;
      return wd;
    }
    const wd = ino.nextWd++;
    ino.watches.set(wd, { path: canon, mask: mask >>> 0, isDir: !!node.isDir });
    return wd;
  }

  /** inotify_rm_watch: the watch goes, with an IN_IGNORED event. */
  _inotifyRmWatch(id, wd) {
    const ino = this._inotify.get(id);
    if (!ino.watches.delete(wd)) return -ERRNO.EINVAL;
    this._inotifyQueue(id, wd, IN_IGNORED, 0, "");
    return 0;
  }

  /** A VFS change at `path` (MemFS detail): the events every instance's watches ask for. */
  _inotifyEvent(path, detail) {
    if (!detail || !this._inotify || !this._inotify.size) return;
    const kinds = EVENTS[detail];
    if (!kinds) return;
    const slash = path.lastIndexOf("/");
    const dir = slash <= 0 ? "/" : path.slice(0, slash), name = path.slice(slash + 1);
    // A rename's two halves share a cookie.
    let cookie = 0;
    if (detail.startsWith("move-from")) cookie = this._inotifyCookie = ((this._inotifyCookie || 0) + 1) >>> 0;
    else if (detail.startsWith("move-to")) cookie = this._inotifyCookie || 0;
    for (const [id, ino] of this._inotify) {
      for (const [wd, w] of ino.watches) {
        let fired = false;
        if (w.path === dir && path !== "/" && kinds[0] && (w.mask & kinds[0] & IN_ALL_EVENTS)) {
          this._inotifyQueue(id, wd, kinds[0], cookie, name);
          fired = true;
        }
        if (w.path === path && kinds[1]) {
          const self = kinds[1] === IN_DELETE_SELF || kinds[1] === IN_MOVE_SELF;
          if (w.mask & kinds[1] & IN_ALL_EVENTS) {
            this._inotifyQueue(id, wd, kinds[1] | (w.isDir && !self ? IN_ISDIR : 0), 0, "");
            fired = true;
          }
          if (kinds[1] === IN_DELETE_SELF) { // the watched node is gone: so is the watch
            this._inotifyQueue(id, wd, IN_IGNORED, 0, "");
            ino.watches.delete(wd);
            continue;
          }
        }
        if (fired && (w.mask & IN_ONESHOT)) {
          this._inotifyQueue(id, wd, IN_IGNORED, 0, "");
          ino.watches.delete(wd);
        }
      }
    }
  }

  /** Append one `struct inotify_event` to instance `id`'s queue (an identical last one is merged, as Linux does). */
  _inotifyQueue(id, wd, mask, cookie, name) {
    const bytes = new TextEncoder().encode(name);
    const len = name ? Math.ceil((bytes.length + 1) / 16) * 16 : 0;
    const ev = new Uint8Array(16 + len);
    const dv = new DataView(ev.buffer);
    dv.setInt32(0, wd, true);
    dv.setUint32(4, mask >>> 0, true);
    dv.setUint32(8, cookie >>> 0, true);
    dv.setUint32(12, len, true);
    ev.set(bytes, 16);
    const p = this._pipeGet(id);
    const last = p.chunks.length > p.head ? p.chunks[p.chunks.length - 1] : null;
    if (last && last.length === ev.length && last.every((b, i) => b === ev[i])) return;
    p.chunks.push(ev);
    p.avail += ev.length;
    this._wake?.(); // a guest blocked reading the instance
  }

  /** Read whole events from instance `id` into guest `dstPhys` (count bytes). */
  _inotifyRead(id, dstPhys, count) {
    const p = this._pipes.get(id);
    if (!p || p.avail <= 0) return 0;
    if (p.chunks[p.head].length > count) return -ERRNO.EINVAL;
    const dst = new Uint8Array(this._memory.buffer);
    let copied = 0;
    while (p.head < p.chunks.length && copied + p.chunks[p.head].length <= count) {
      const ch = p.chunks[p.head];
      dst.set(ch, dstPhys + copied);
      copied += ch.length;
      p.chunks[p.head++] = null;
    }
    if (p.head >= p.chunks.length) { p.chunks = []; p.head = 0; }
    p.avail -= copied;
    return copied;
  }

  /** A description opened for writing was released: IN_CLOSE_WRITE. */
  _inotifyClosed(hostFd) {
    if (!this._inotify || !this._inotify.size) return;
    const d = this._memfs.openFiles.get(hostFd);
    if (d && (d.flags & 3) !== 0 && d.node && !d.node.isDir) this._inotifyEvent(this._memfs._pathOf(d.node), "close-write");
  }
}

export const inotifyMethods = Inotify.prototype;
