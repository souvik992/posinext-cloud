import { createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import type { Socket } from 'node:net';

// A small stand-in IMAP server for the support mailbox tests (plain TCP): LOGIN, SELECT INBOX, UID SEARCH, UID FETCH
// BODY.PEEK[], LOGOUT. Messages are added with add(); `commands` records what the client sent (passwords masked).

export interface FakeImap {
  port: number;
  add(raw: string): number;
  commands: string[];
  uidValidity: number;
  password: string;
  close(): Promise<void>;
}

export async function startFakeImap(o: { user?: string; password?: string; tls?: { key: string; cert: string } } = {}): Promise<FakeImap> {
  const mail: Array<{ uid: number; raw: Buffer }> = [];
  let next = 1;
  const st: FakeImap = {
    port: 0, commands: [], uidValidity: 777, password: o.password ?? 'app-pass',
    add(raw) { const uid = next++; mail.push({ uid, raw: Buffer.from(raw.replace(/\r?\n/g, '\r\n'), 'utf8') }); return uid; },
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
  const sockets = new Set<Socket>();
  const handle = (sock: Socket) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.write('* OK fake IMAP ready\r\n');
    let buf = '';
    let authed = false;
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const [tag, cmd = '', ...rest] = line.split(' ');
        const args = rest.join(' ');
        st.commands.push(cmd.toUpperCase() === 'LOGIN' ? `LOGIN ${args.split(' ')[0]} ***` : `${cmd} ${args}`.trim());
        const up = cmd.toUpperCase();
        if (up === 'LOGIN') {
          const m = /^"((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/.exec(args);
          const ok = m && m[2]!.replace(/\\(.)/g, '$1') === st.password && (!o.user || m[1] === o.user);
          if (ok) authed = true;
          sock.write(ok ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        } else if (up === 'LOGOUT') { sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); }
        else if (!authed) sock.write(`${tag} BAD log in first\r\n`);
        else if (up === 'SELECT') sock.write(`* ${mail.length} EXISTS\r\n* OK [UIDVALIDITY ${st.uidValidity}] ok\r\n* OK [UIDNEXT ${next}] ok\r\n${tag} OK [READ-WRITE] selected\r\n`);
        else if (up === 'UID' && /^SEARCH/i.test(args)) {
          const from = Number(/UID (\d+):\*/i.exec(args)?.[1] ?? 1);
          const found = mail.filter((m) => m.uid >= from).map((m) => m.uid);
          if (!found.length && mail.length) found.push(mail.at(-1)!.uid); // n:* always includes the last message
          sock.write(`* SEARCH${found.map((u) => ` ${u}`).join('')}\r\n${tag} OK search done\r\n`);
        } else if (up === 'UID' && /^FETCH/i.test(args)) {
          const uid = Number(/^FETCH (\d+)/i.exec(args)?.[1]);
          const m = mail.find((x) => x.uid === uid);
          if (m) { sock.write(`* ${uid} FETCH (UID ${uid} BODY[]<0> {${m.raw.length}}\r\n`); sock.write(m.raw); sock.write(')\r\n'); }
          sock.write(`${tag} OK fetch done\r\n`);
        } else sock.write(`${tag} BAD unknown\r\n`);
      }
    });
  };
  const server = o.tls ? createTlsServer({ key: o.tls.key, cert: o.tls.cert }, handle) : createServer(handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  st.port = (server.address() as { port: number }).port;
  return st;
}
