import { inflateRawSync } from 'zlib';

/**
 * Leitor de ZIP mínimo (sem dependência externa): lê o diretório central e
 * extrai as entradas com método STORE (0) ou DEFLATE (8) — o que qualquer
 * compactador comum (Windows, macOS, sistemas de NF-e) gera.
 *
 * Proteções (arquivo vem do usuário):
 *  - limite de entradas e de bytes descompactados (zip bomb);
 *  - ignora pastas, `__MACOSX/` e arquivos ocultos;
 *  - ZIP64 / criptografado → erro claro.
 *
 * Ex.: readZipEntries(buf, { only: /\.xml$/i }) → [{ name: "4126…-nfe.xml", data: <Buffer> }]
 */
export interface ZipEntry {
  name: string;
  data: Buffer;
}

export class ZipReadError extends Error {}

export function isZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
}

export function readZipEntries(
  buf: Buffer,
  opts: { only?: RegExp; maxEntries?: number; maxTotalBytes?: number } = {},
): ZipEntry[] {
  const maxEntries = opts.maxEntries ?? 3000;
  const maxTotal = opts.maxTotalBytes ?? 200 * 1024 * 1024;

  // End of Central Directory: assinatura 0x06054b50 nos últimos 64 KiB + 22.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipReadError('Arquivo ZIP inválido ou corrompido');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipReadError('ZIP64 não suportado');
  if (count > maxEntries) throw new ZipReadError(`ZIP com arquivos demais (${count}; máximo ${maxEntries})`);

  const out: ZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new ZipReadError('Diretório do ZIP corrompido');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    // bit 11 = nome em UTF-8; senão CP437 (latin1 é aproximação suficiente p/ nome).
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;

    const base = name.split('/').pop() ?? '';
    if (name.endsWith('/') || name.startsWith('__MACOSX/') || base.startsWith('.')) continue;
    if (opts.only && !opts.only.test(name)) continue;
    if (flags & 0x1) throw new ZipReadError(`Arquivo protegido por senha: ${name}`);

    total += size;
    if (total > maxTotal) throw new ZipReadError('Conteúdo do ZIP grande demais');

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new ZipReadError(`Entrada corrompida: ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) + 1024 });
    else throw new ZipReadError(`Compressão não suportada (${method}) em ${name}`);
    out.push({ name, data });
  }
  return out;
}
