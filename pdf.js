// Pakkauslista PDF-tiedostoksi ilman kirjastoja.
// Käytetään PDF:n vakiofontteja (Helvetica), joissa on ä, ö, å ja muut länsieurooppalaiset merkit
// (WinAnsiEncoding). Muut merkit (esim. emojit) jätetään pois.
//
// teePdf(otsikko, alaotsikko, ryhmat) -> Blob
//   ryhmat: [{ nimi, vari: '#rrggbb' | null, tavarat: [{ nimi, pakattu }] }]

const LEVEYS = 595, KORKEUS = 842;   // A4 pisteinä
const REUNA = 50;
const RIVEJA_MAX = 78;               // merkkiä riville ennen rivitystä (12 pt Helvetica)

// WinAnsi: Latin-1 sellaisenaan, lisäksi muutama yleinen merkki 0x80–0x9F-alueelta.
const ERIKOIS = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94,
  '–': 0x96, '—': 0x97, '™': 0x99, 'š': 0x9a, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f, 'Š': 0x8a, 'Ž': 0x8e, 'Œ': 0x8c };

function winAnsi(teksti) {
  let tulos = '';
  for (const m of teksti) {
    const k = m.codePointAt(0);
    const koodi = ERIKOIS[m] ?? ((k >= 0x20 && k < 0x7f) || (k >= 0xa0 && k <= 0xff) ? k : null);
    if (koodi === null) continue;   // merkki puuttuu fontista (esim. emoji): jätetään pois
    const merkki = String.fromCharCode(koodi);
    tulos += merkki === '(' || merkki === ')' || merkki === '\\' ? '\\' + merkki : merkki;
  }
  return tulos;
}

// Poistaa merkit, joita fontissa ei ole, ja ylimääräiset välilyönnit.
const siisti = teksti => [...teksti].filter(m => {
  const k = m.codePointAt(0);
  return ERIKOIS[m] || (k >= 0x20 && k < 0x7f) || (k >= 0xa0 && k <= 0xff);
}).join('').replace(/\s+/g, ' ').trim();

function rivita(teksti, max = RIVEJA_MAX) {
  const rivit = [];
  let rivi = '';
  for (const sana of teksti.split(/\s+/)) {
    if (!sana) continue;
    if (rivi && (rivi + ' ' + sana).length > max) { rivit.push(rivi); rivi = ''; }
    let s = sana;
    while (s.length > max) { if (rivi) { rivit.push(rivi); rivi = ''; } rivit.push(s.slice(0, max)); s = s.slice(max); }
    rivi = rivi ? rivi + ' ' + s : s;
  }
  if (rivi) rivit.push(rivi);
  return rivit.length ? rivit : [''];
}

const rgb = hex => [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');
const luku = n => n.toFixed(1);

export function teePdf(otsikko, alaotsikko, ryhmat) {
  const sivut = [];
  let s = '', y = 0;

  const uusiSivu = () => {
    if (s) sivut.push(s);
    s = '';
    y = KORKEUS - REUNA;
  };
  const tila = tarve => { if (y - tarve < REUNA) uusiSivu(); };
  const teksti = (x, yy, koko, lihava, vari, t) => {
    s += `${vari} rg BT /${lihava ? 'F2' : 'F1'} ${koko} Tf ${luku(x)} ${luku(yy)} Td (${winAnsi(t)}) Tj ET\n`;
  };

  uusiSivu();
  teksti(REUNA, y - 20, 22, true, '0.106 0.106 0.106', otsikko);
  teksti(REUNA, y - 40, 11, false, '0.42 0.42 0.42', alaotsikko);
  y -= 60;

  for (const ryhma of ryhmat) {
    if (!ryhma.tavarat.length) continue;
    if (ryhma.nimi) {
      tila(36 + 20);   // otsikko ja vähintään yksi tavara samalle sivulle
      y -= 22;
      const vari = ryhma.vari ? rgb(ryhma.vari) : '0.6 0.6 0.6';
      s += `${vari} rg ${REUNA} ${luku(y - 3)} 5 16 re f\n`;
      teksti(REUNA + 12, y, 15, true, '0.106 0.106 0.106', siisti(ryhma.nimi));
      y -= 10;
    }
    for (const t of ryhma.tavarat) {
      const rivit = rivita(siisti(t.nimi));
      tila(rivit.length * 16 + 6);
      y -= 18;
      // Valintaruutu ja pakatulle rasti
      const rx = REUNA + 2, ry = y - 2;
      s += `0.35 0.35 0.35 RG 1 w ${rx} ${luku(ry)} 11 11 re S\n`;
      if (t.pakattu) {
        s += `0.106 0.106 0.106 RG 1.6 w ${luku(rx + 2.2)} ${luku(ry + 5.5)} m ${luku(rx + 4.6)} ${luku(ry + 2.6)} l `
          + `${luku(rx + 9)} ${luku(ry + 9)} l S\n`;
      }
      rivit.forEach((r, i) => {
        if (i) y -= 15;
        teksti(REUNA + 22, y, 12, false, '0.106 0.106 0.106', r);
      });
    }
    y -= 6;
  }
  sivut.push(s);

  // PDF-rakenne: 1 katalogi, 2 sivupuu, 3–4 fontit, sitten sivu + sisältö kullekin sivulle.
  const oliot = [];
  const sivuIdt = sivut.map((_, i) => 5 + i * 2);
  oliot[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  oliot[2] = `<< /Type /Pages /Kids [${sivuIdt.map(id => id + ' 0 R').join(' ')}] /Count ${sivut.length} >>`;
  oliot[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  oliot[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  sivut.forEach((sisalto, i) => {
    const sivu = 5 + i * 2;
    oliot[sivu] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${LEVEYS} ${KORKEUS}] `
      + `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${sivu + 1} 0 R >>`;
    oliot[sivu + 1] = `<< /Length ${sisalto.length} >>\nstream\n${sisalto}endstream`;
  });

  // Kaikki merkit ovat yksitavuisia (0–255), joten merkkijonon pituus = tavumäärä.
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const sijainnit = [];
  for (let id = 1; id < oliot.length; id++) {
    sijainnit[id] = pdf.length;
    pdf += `${id} 0 obj\n${oliot[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${oliot.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < oliot.length; id++) pdf += String(sijainnit[id]).padStart(10, '0') + ' 00000 n \n';
  pdf += `trailer\n<< /Size ${oliot.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const tavut = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) tavut[i] = pdf.charCodeAt(i);
  return new Blob([tavut], { type: 'application/pdf' });
}
