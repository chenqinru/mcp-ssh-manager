import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';
import streams from 'ssh2-streams';
import { pathToFileURL } from 'node:url';

export function serveSFTP(sftp, root) {
  const { STATUS_CODE, OPEN_MODE } = ssh2.utils.sftp;
          /** @type {Map<string, any>} */
          const handles = new Map();
          let counter = 0;
          const real = p => path.join(root, path.normalize('/' + p));
          const newHandle = value => {
            const id = Buffer.from(`h${counter++}`);
            handles.set(id.toString(), value);
            return id;
          };

          sftp.on('OPENDIR', (reqid, dir) => {
            try {
              handles.set(`d${counter}`, { entries: fs.readdirSync(real(dir)), dir, sent: false });
              sftp.handle(reqid, Buffer.from(`d${counter++}`));
            } catch { sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE); }
          });
          sftp.on('READDIR', (reqid, handle) => {
            const state = handles.get(handle.toString());
            if (!state || state.sent) return sftp.status(reqid, STATUS_CODE.EOF);
            state.sent = true;
            sftp.name(reqid, state.entries.map(name => {
              const st = fs.lstatSync(path.join(real(state.dir), name));
              return {
                filename: name,
                longname: name,
                attrs: { mode: st.mode, size: st.size, uid: st.uid, gid: st.gid,
                  atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) },
              };
            }));
          });
          sftp.on('OPEN', (reqid, filename, flags) => {
            try {
              const mode = (flags & OPEN_MODE.WRITE) ? 'w' : 'r';
              sftp.handle(reqid, newHandle({ fd: fs.openSync(real(filename), mode), pos: 0 }));
            } catch { sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE); }
          });
          sftp.on('READ', (reqid, handle, offset, length) => {
            const state = handles.get(handle.toString());
            const buf = Buffer.alloc(length);
            const read = fs.readSync(state.fd, buf, 0, length, offset);
            if (read === 0) return sftp.status(reqid, STATUS_CODE.EOF);
            sftp.data(reqid, buf.subarray(0, read));
          });
          sftp.on('FSTAT', (reqid, handle) => {
            try {
              const st = fs.fstatSync(handles.get(handle.toString()).fd);
              sftp.attrs(reqid, { size: st.size, mode: st.mode, uid: st.uid, gid: st.gid,
                atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
            } catch { sftp.status(reqid, STATUS_CODE.FAILURE); }
          });
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const state = handles.get(handle.toString());
            fs.writeSync(state.fd, data, 0, data.length, offset);
            sftp.status(reqid, STATUS_CODE.OK);
          });
          sftp.on('CLOSE', (reqid, handle) => {
            const state = handles.get(handle.toString());
            if (state?.fd !== undefined) { try { fs.closeSync(state.fd); } catch { /* fine */ } }
            handles.delete(handle.toString());
            sftp.status(reqid, STATUS_CODE.OK);
          });
          // REALPATH is how a client learns where '.' actually is. Without it a
          // file browser opens on a directory it cannot name.
          sftp.on('REALPATH', (reqid, given) => {
            const resolved = given === '.' ? '/home/demo' : path.posix.normalize(given);
            sftp.name(reqid, [{ filename: resolved, longname: resolved, attrs: {} }]);
          });
          sftp.on('MKDIR', (reqid, dir) => {
            try { fs.mkdirSync(real(dir)); sftp.status(reqid, STATUS_CODE.OK); }
            catch { sftp.status(reqid, STATUS_CODE.FAILURE); }
          });
          sftp.on('RENAME', (reqid, from, to) => {
            try { fs.renameSync(real(from), real(to)); sftp.status(reqid, STATUS_CODE.OK); }
            catch { sftp.status(reqid, STATUS_CODE.FAILURE); }
          });
          sftp.on('REMOVE', (reqid, file) => {
            try { fs.unlinkSync(real(file)); sftp.status(reqid, STATUS_CODE.OK); }
            catch { sftp.status(reqid, STATUS_CODE.FAILURE); }
          });
          sftp.on('RMDIR', (reqid, dir) => {
            try { fs.rmdirSync(real(dir)); sftp.status(reqid, STATUS_CODE.OK); }
            catch { sftp.status(reqid, STATUS_CODE.FAILURE); }
          });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 const sftp = new streams.SFTPStream({ server: true });
 serveSFTP(sftp, process.argv[2]);
 // The PTY combines descriptors. Verify that a helper notice cannot enter the
 // binary channel on any Node version, independent of deprecation warnings.
 sftp.once('REALPATH', () => process.stderr.write('fixture sftp notice\n'));
 process.stdin.pipe(sftp).pipe(process.stdout);
}
