import { deflateRawSync } from 'zlib';
import { extractOrderRefs, nameMatches, parseNfeDetail, parseNfeXml } from './nfe-parser.util';
import { isZip, readZipEntries } from './zip-reader.util';

const XML = `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe versao="4.00" Id="NFe41261100000000000100550010000000011000000011"><ide><natOp>VENDA DE MERCADORIAS</natOp><serie>1</serie><nNF>1</nNF><dhEmi>2026-11-26T10:52:23-03:00</dhEmi><tpNF>1</tpNF></ide><emit><CNPJ>00000000000100</CNPJ><xNome>FABRICA TESTE LTDA</xNome><xFant>Fabrica</xFant></emit><dest><CNPJ>11111111000111</CNPJ><xNome>LOJA TESTE</xNome></dest><det nItem="1"><prod><cProd>A1</cProd><xProd>DIVISOR &amp; ORGANIZADOR</xProd><qCom>2.0000</qCom><vProd>100.00</vProd></prod><infAdProd>LARG: 500mm  PROF: 411mm  HELENA 11914 BRASPRESS</infAdProd></det><total><ICMSTot><vProd>100.00</vProd><vFrete>0.00</vFrete><vDesc>0.00</vDesc><vNF>100.00</vNF></ICMSTot></total><infAdic><infCpl>SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE IPI.. HELENA 11914 BRASPRESS</infCpl></infAdic></infNFe></NFe><protNFe><infProt><chNFe>41261100000000000100550010000000011000000011</chNFe><cStat>100</cStat></infProt></protNFe></nfeProc>`;

/** ZIP mínimo (1 entrada deflate) para testar o leitor. */
function zipOf(name: string, content: Buffer): Buffer {
  const comp = deflateRawSync(content);
  const nameB = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(nameB.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(content.length, 24); cd.writeUInt16LE(nameB.length, 28);
  cd.writeUInt32LE(0, 42);
  const body = Buffer.concat([local, nameB, comp]);
  const cdAll = Buffer.concat([cd, nameB]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cdAll.length, 12); end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, cdAll, end]);
}

describe('nfe-parser', () => {
  it('lê os campos principais e a referência do pedido', () => {
    const n = parseNfeXml(XML);
    expect(n.chave).toBe('41261100000000000100550010000000011000000011');
    expect(n.numero).toBe('1');
    expect(n.valorTotal).toBe(100);
    expect(n.emitenteNome).toBe('Fabrica');
    expect(n.itens[0].descricao).toBe('DIVISOR & ORGANIZADOR');
    expect(n.statusSefaz).toBe('100');
    expect(n.refs.map((r) => [r.numero, r.nome, r.transportadora])).toEqual([['11914', 'HELENA', 'BRASPRESS']]);
  });
  it('referência com nome composto, "PEDIDO nº" e texto sem referência', () => {
    expect(extractOrderRefs('IPI.. MARIA SILVA 11904 BRASPRESS', [])[0].nome).toBe('MARIA SILVA');
    expect(extractOrderRefs('Referente ao Pedido nº 2033. Obrigado', []).map((r) => r.numero)).toEqual(['2033']);
    expect(extractOrderRefs('Total aproximado de tributos: R$ 96,21 (25,86%)', [])).toEqual([]);
  });
  it('confere o nome (1º nome ou sobrenome)', () => {
    expect(nameMatches('ROGULSKI', 'Ana Paula Rogulski')).toBe(true);
    expect(nameMatches('HELENA', 'Maria Souza')).toBe(false);
    expect(nameMatches(null, 'Maria')).toBeNull();
  });
  it('rejeita XML que não é NF-e', () => {
    expect(() => parseNfeXml('<foo/>')).toThrow();
    expect(() => parseNfeDetail('<foo/>')).toThrow();
  });
  it('detalhe para a tela: itens, totais, observação e protocolo', () => {
    const d = parseNfeDetail(XML);
    expect(d.numero).toBe('1');
    expect(d.tipo).toBe('saida');
    expect(d.emitente.doc).toBe('00000000000100');
    expect(d.itens).toHaveLength(1);
    expect(d.itens[0]).toMatchObject({ n: 1, codigo: 'A1', descricao: 'DIVISOR & ORGANIZADOR', quantidade: 2, valor: 100 });
    expect(d.totais.total).toBe(100);
    expect(d.infCpl).toContain('HELENA 11914 BRASPRESS');
    expect(d.protocolo?.status).toBe('100');
    expect(d.duplicatas).toEqual([]);
  });
});

describe('zip-reader', () => {
  it('extrai XML de um ZIP deflate', () => {
    const z = zipOf('notas/1-nfe.xml', Buffer.from(XML));
    expect(isZip(z)).toBe(true);
    const e = readZipEntries(z, { only: /\.xml$/i });
    expect(e).toHaveLength(1);
    expect(parseNfeXml(e[0].data.toString('utf8')).numero).toBe('1');
  });
});
