import {
  doc, onSnapshot, writeBatch, deleteField, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/13.2.0/firebase-firestore.js';
import { kuukausisiivous } from './siivous.js';
import { tietokanta, poistaKopio, kunListaPaattyy, siivoaVanhat, kelpaaId } from './kopiot.js';
import { teePdf } from './pdf.js';

// Sovellus ei muista listoja: listaan pääsee vain sen linkillä.
// Ainoa poikkeus: tässä välilehdessä juuri aloitettu, vielä tyhjä lista säilyy uudelleenlatauksessa
// (sessionStorage, tyhjenee kun välilehti suljetaan).
const LUONNOS = 'pakkauslista-luonnos';

// Kategorioiden pastellivärit: [tausta, tumma sävy valintaruudulle ja laskurille].
// Väri tallentuu kategoriaan numerona, joten järjestystä ei saa muuttaa (uudet loppuun).
const VARIT = [
  ['#fde2cf', '#b0582a'],   // persikka
  ['#d3efe0', '#2c7f57'],   // minttu
  ['#e3dbf6', '#6550a8'],   // laventeli
  ['#d5e8fa', '#2d6aa6'],   // taivas
  ['#faefc2', '#86690c'],   // sitruuna
  ['#f8d9e3', '#a8405f'],   // ruusu
  ['#e1ebd2', '#58763a'],   // salvia
  ['#ece2d5', '#80603f'],   // hiekka
];
const MUUT_VARI = ['#eeeeee', '#6b6b6b'];

const $ = id => document.getElementById(id);
const lista = $('lista');
const lomake = $('lomake'), kentta = $('uusi'), kohdeNappi = $('kohde'), jaa = $('jaa');
const paattynyt = $('paattynyt'), aloitus = $('aloitus');
const ladataan = $('ladataan'), offline = $('offline'), ilmoitus = $('ilmoitus');

let listaId = null;      // null = aloitussivu
let luonnos = false;     // true = lista on vasta luotu eikä sitä ole vielä tallennettu
let tuotteet = {};       // { tuoteId: { nimi, pakattu, luotu, kategoria? } }
let kategoriat = {};     // { kategoriaId: { nimi, vari, luotu } }
let kohde = null;        // kategoria, johon uusi tavara lisätään (null = ei kategoriaa)
let suljetut = new Set(); // suljetut kategoriat tällä laitteella ('pakatut' = Pakatut-osio)
let lopeta = null;       // nykyisen kuuntelijan lopetus
let tallentamatta = null; // tässä välilehdessä luotu lista, jonka tallennus odottaa palvelimen vahvistusta

const lueLuonnos = () => { try { return sessionStorage.getItem(LUONNOS); } catch { return null; } };
const asetaLuonnos = id => {
  try { id ? sessionStorage.setItem(LUONNOS, id) : sessionStorage.removeItem(LUONNOS); } catch {}
};

// --- Tunnukset: kryptografisesti satunnaiset ---

function satunnainen(tavuja) {
  const t = crypto.getRandomValues(new Uint8Array(tavuja));
  return btoa(String.fromCharCode(...t)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const uusiListaId = () => satunnainen(16);   // 128 bittiä, 22 merkkiä
const heksa = () => [...crypto.getRandomValues(new Uint8Array(8))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
const listaRef = () => doc(tietokanta(listaId), 'listat', listaId);

// --- Tilat ---

function nayta(tila) {
  aloitus.hidden = tila !== 'aloitus';
  paattynyt.hidden = tila !== 'paattynyt';
  ladataan.hidden = tila !== 'ladataan';
  const auki = tila === 'lista';
  lista.hidden = !auki;
  lomake.hidden = !(auki || tila === 'ladataan');
  jaa.hidden = !(auki && !luonnos);   // tyhjää luonnosta ei voi jakaa (linkki näyttäisi päättyneen listan)
}

// Kun näkymä vaihtuu toiseen listaan tai aloitussivulle, edellisen listan ikkunat suljetaan.
function lopetaKuuntelu() {
  if (lopeta) { lopeta(); lopeta = null; }
  for (const ikkuna of document.querySelectorAll('dialog[open]')) ikkuna.close();
}

// Lista korvaa nykyisen sivun historiassa, joten takaisin-nappi ei palaa aloitussivulle.
function asetaOsoite(id) {
  const uusi = id ? '#' + id : location.pathname;
  if ((id || '') !== location.hash.slice(1)) history.replaceState(null, '', uusi);
}

function tyhjennaTila() {
  tuotteet = {};
  kategoriat = {};
  kohde = null;
  suljetut = new Set();
}

function naytaAloitus() {
  lopetaKuuntelu();
  listaId = null;
  luonnos = false;
  tyhjennaTila();
  asetaOsoite(null);
  nayta('aloitus');
}

// Uusi lista saa heti oman osoitteen. Se tallennetaan, kun siihen lisätään ensimmäinen
// kategoria tai tavara.
function aloitaLuonnos(id = uusiListaId()) {
  lopetaKuuntelu();
  listaId = id;
  luonnos = true;
  tyhjennaTila();
  asetaLuonnos(id);
  asetaOsoite(id);
  nayta('lista');
  piirra();
}

function avaa(id) {
  lopetaKuuntelu();
  if (id !== listaId) tyhjennaTila();
  listaId = id;
  luonnos = false;
  asetaOsoite(id);
  nayta('ladataan');

  // includeMetadataChanges: saadaan tieto myös silloin, kun palvelin vahvistaa,
  // ettei listaa ole (välimuistin tieto ei muutu, vain fromCache).
  lopeta = onSnapshot(listaRef(), { includeMetadataChanges: true }, snap => {
    if (!snap.exists()) {
      // Tässä välilehdessä juuri luotu lista, jonka tallennusta palvelin ei ole vielä vahvistanut.
      // Palvelimen vastaus "ei ole" voi ehtiä ennen tallennusta (varsinkin kun sovellus on auki
      // useammassa välilehdessä), joten se ei vielä tarkoita, että lista on päättynyt.
      if (tallentamatta === id) return;
      // Välimuistissa ei ole listaa eikä palvelimelta saatu vastausta: odotetaan yhteyttä.
      if (snap.metadata.fromCache && !snap.metadata.hasPendingWrites) return nayta('ladataan');
      // Tällä laitteella aloitettu, vielä tyhjä lista (esim. sivu ladattiin uudelleen).
      if (lueLuonnos() === id) return aloitaLuonnos(id);
      return paattyi();
    }
    const data = snap.data();
    tuotteet = data.tuotteet || {};
    kategoriat = data.kategoriat || {};
    if (!Object.keys(tuotteet).length && !Object.keys(kategoriat).length) return paattyi();
    nayta('lista');
    piirra();
  }, virhe);
}

// Lista päättyi: näytetään ilmoitus ja poistetaan listan offline-kopio tältä laitteelta.
function paattyi() {
  lopetaKuuntelu();
  nayta('paattynyt');
  if (listaId) poistaKopio(listaId);
}

// Toinen välilehti huomasi saman listan päättyneen ja poistaa sen kopion.
kunListaPaattyy(id => {
  if (id === listaId && !luonnos) {
    lopetaKuuntelu();
    nayta('paattynyt');
  }
  poistaKopio(id, false);
});

function virhe(e) {
  // Säännöt estävät tyhjän, vanhentuneen tai olemattoman listan lukemisen ja muokkaamisen.
  if (e && e.code === 'permission-denied') paattyi();
  else console.error(e);
}

// --- Apufunktiot ---

const luotuJarjestys = ([, a], [, b]) => (a.luotu || 0) - (b.luotu || 0);
const kelpaa = o => o && typeof o.nimi === 'string';
const jarjestetytKategoriat = () => Object.entries(kategoriat).filter(([, k]) => kelpaa(k)).sort(luotuJarjestys);
// Tavaran kategoria, tai null, jos sillä ei ole kategoriaa (tai kategoria on poistettu).
const kategoriaOf = t => (t.kategoria && kelpaa(kategoriat[t.kategoria]) ? t.kategoria : null);
const variOf = kid => (kid && VARIT[kategoriat[kid].vari]) || MUUT_VARI;

function variTyyli(el, kid) {
  const [vaalea, tumma] = variOf(kid);
  el.style.setProperty('--kv', vaalea);
  el.style.setProperty('--kt', tumma);
}

// Kohdekategoria pysyy voimassa vain, jos se on yhä olemassa. Muuten ensimmäinen kategoria.
function tarkistaKohde() {
  if (kohde && kelpaa(kategoriat[kohde])) return;
  const ensimmainen = jarjestetytKategoriat()[0];
  kohde = ensimmainen ? ensimmainen[0] : null;
}

// --- Piirtäminen ---

function piirra() {
  tarkistaKohde();
  lista.textContent = '';

  const kaikki = Object.entries(tuotteet).filter(([, t]) => kelpaa(t)).sort(luotuJarjestys);
  const katLista = jarjestetytKategoriat();
  const pakkaamatta = kid => kaikki.filter(([, t]) => !t.pakattu && kategoriaOf(t) === kid);
  const pakatut = kaikki.filter(([, t]) => t.pakattu);

  // Tavarat ilman kategoriaa: ilman otsikkoa, jos kategorioita ei ole, muuten Muut-osiona lopussa.
  if (!katLista.length) {
    const ul = document.createElement('ul');
    for (const [tid, t] of pakkaamatta(null)) ul.append(rivi(tid, t, null, false));
    lista.append(ul);
  }

  for (const [kid, k] of katLista) {
    lista.append(osio(kid, k.nimi, pakkaamatta(kid),
      kaikki.some(([, t]) => kategoriaOf(t) === kid)));
  }
  if (katLista.length && pakkaamatta(null).length) {
    lista.append(osio(null, 'Muut', pakkaamatta(null), true));
  }

  const uusiKat = document.createElement('button');
  uusiKat.type = 'button';
  uusiKat.className = 'uusi-kategoria';
  uusiKat.textContent = '+ Uusi kategoria';
  uusiKat.addEventListener('click', () => avaaKategoria(null));
  lista.append(uusiKat);

  if (!kaikki.length && !katLista.length) {
    const ohje = document.createElement('p');
    ohje.className = 'ohje';
    ohje.textContent = 'Tee kategorioita, esimerkiksi Illalla ja Aamulla, ja lisää niihin tavarat. '
      + 'Pakatuksi merkitty tavara siirtyy Pakatut-osioon.';
    lista.append(ohje);
  }

  if (pakatut.length) lista.append(pakatutOsio(pakatut));

  if (kaikki.length) {
    const lataa = document.createElement('button');
    lataa.type = 'button';
    lataa.className = 'lataa';
    lataa.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>';
    lataa.setAttribute('aria-label', 'Lataa lista (PDF)');
    lataa.title = 'Lataa lista (PDF)';
    lataa.addEventListener('click', lataaPdf);
    lista.append(lataa);
  }

  // Lomakkeen kategoriavalitsin
  kohdeNappi.textContent = kohde ? kategoriat[kohde].nimi : 'Ei kategoriaa';
  kohdeNappi.hidden = !katLista.length;
  variTyyli(kohdeNappi, kohde);
  kentta.placeholder = kohde ? 'Uusi tavara' : 'Uusi tavara';
}

function otsikko(nimi, maara, auki, toiminto) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'otsikko';
  b.setAttribute('aria-expanded', auki ? 'true' : 'false');
  const nuoli = document.createElement('span');
  nuoli.className = 'nuoli';
  nuoli.setAttribute('aria-hidden', 'true');
  const teksti = document.createElement('span');
  teksti.className = 'otsikkoteksti';
  teksti.textContent = nimi;
  b.append(nuoli, teksti, maara);
  b.addEventListener('click', toiminto);
  return b;
}

function vaihdaAuki(avain) {
  suljetut.has(avain) ? suljetut.delete(avain) : suljetut.add(avain);
  piirra();
}

function osio(kid, nimi, tavarat, onTavaroita) {
  const avain = kid || 'muut';
  const auki = !suljetut.has(avain);
  const s = document.createElement('section');
  s.className = 'osio';
  variTyyli(s, kid);

  // Laskuri: pakkaamatta olevien määrä, tai ✓ kun kaikki on pakattu.
  const maara = document.createElement('span');
  maara.className = 'laskuri';
  if (tavarat.length) {
    maara.textContent = tavarat.length;
    maara.setAttribute('aria-label', tavarat.length + ' pakkaamatta');
  } else if (onTavaroita) {
    maara.textContent = '✓';
    maara.classList.add('valmis');
    maara.setAttribute('aria-label', 'kaikki pakattu');
  } else {
    maara.hidden = true;
  }

  const ylarivi = document.createElement('div');
  ylarivi.className = 'ylarivi';
  ylarivi.append(otsikko(nimi, maara, auki, () => vaihdaAuki(avain)));
  if (kid) {
    const muokkaa = document.createElement('button');
    muokkaa.type = 'button';
    muokkaa.className = 'muokkaa';
    muokkaa.setAttribute('aria-label', 'Muokkaa kategoriaa ' + nimi);
    muokkaa.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>';
    muokkaa.addEventListener('click', () => avaaKategoria(kid));
    ylarivi.append(muokkaa);
  }
  s.append(ylarivi);

  if (auki) {
    const ul = document.createElement('ul');
    for (const [tid, t] of tavarat) ul.append(rivi(tid, t, kid, false));
    s.append(ul);
    if (kid) {
      const lisaa = document.createElement('button');
      lisaa.type = 'button';
      lisaa.className = 'lisaa-tanne';
      lisaa.textContent = '+ Lisää tavara';
      lisaa.addEventListener('click', () => {
        kohde = kid;
        piirra();
        kentta.focus();
      });
      s.append(lisaa);
    }
  }
  return s;
}

function pakatutOsio(pakatut) {
  const auki = !suljetut.has('pakatut');
  const s = document.createElement('section');
  s.className = 'osio pakatut';
  const maara = document.createElement('span');
  maara.className = 'laskuri';
  maara.textContent = pakatut.length;
  const ylarivi = document.createElement('div');
  ylarivi.className = 'ylarivi';
  ylarivi.append(otsikko('Pakatut', maara, auki, () => vaihdaAuki('pakatut')));
  s.append(ylarivi);
  if (auki) {
    const ul = document.createElement('ul');
    for (const [tid, t] of pakatut) ul.append(rivi(tid, t, kategoriaOf(t), true));
    s.append(ul);
    const alusta = document.createElement('button');
    alusta.type = 'button';
    alusta.className = 'pakkaa-uudelleen';
    alusta.textContent = 'Pakkaa uudelleen';
    alusta.addEventListener('click', () => {
      vahvista('Merkitäänkö kaikki tavarat pakkaamattomiksi?', 'Pakkaa uudelleen', () => {
        muokkaa(Object.fromEntries(Object.entries(tuotteet)
          .filter(([, t]) => kelpaa(t) && t.pakattu)
          .map(([tid, t]) => ['tuotteet.' + tid, { ...t, pakattu: false }])));
      });
    });
    s.append(alusta);
  }
  return s;
}

function rivi(tid, t, kid, naytaKategoria) {
  const li = document.createElement('li');
  if (t.pakattu) li.className = 'pakattu';
  variTyyli(li, kid);

  const nimi = document.createElement('button');
  nimi.type = 'button';
  nimi.className = 'nimi';
  const teksti = document.createElement('span');
  teksti.className = 'teksti';
  teksti.textContent = t.nimi;
  nimi.append(teksti);
  if (naytaKategoria && kid) {
    const merkki = document.createElement('span');
    merkki.className = 'merkki';
    merkki.textContent = kategoriat[kid].nimi;
    nimi.append(merkki);
  }
  nimi.setAttribute('aria-pressed', t.pakattu ? 'true' : 'false');
  pitkaPainallus(nimi, () => siirraTavara(tid, t));
  nimi.addEventListener('click', () => {
    if (nimi.dataset.pitka) { delete nimi.dataset.pitka; return; }
    muokkaa({ ['tuotteet.' + tid]: { ...t, pakattu: !t.pakattu } });
  });

  const poista = document.createElement('button');
  poista.type = 'button';
  poista.className = 'poista';
  poista.textContent = '✕';
  poista.setAttribute('aria-label', 'Poista ' + t.nimi);
  poista.addEventListener('click', () => poistaListalta([tid]));

  li.append(nimi, poista);
  return li;
}

// --- Lista PDF-tiedostona ---
// Koko lista staattisena: kategoriat järjestyksessä, jokaisella tavaralla ruutu (rasti = pakattu).

async function lataaPdf() {
  const nyt = new Date();
  const kaksi = n => String(n).padStart(2, '0');
  const pvm = `${nyt.getDate()}.${nyt.getMonth() + 1}.${nyt.getFullYear()}`;
  const kaikki = Object.entries(tuotteet).filter(([, t]) => kelpaa(t)).sort(luotuJarjestys);
  const tavarat = kid => kaikki.filter(([, t]) => kategoriaOf(t) === kid)
    .map(([, t]) => ({ nimi: t.nimi, pakattu: !!t.pakattu }));
  const katLista = jarjestetytKategoriat();
  const ryhmat = katLista.map(([kid, k]) => ({ nimi: k.nimi, vari: variOf(kid)[1], tavarat: tavarat(kid) }));
  ryhmat.push({ nimi: katLista.length ? 'Muut' : '', vari: null, tavarat: tavarat(null) });
  const pakattu = kaikki.filter(([, t]) => t.pakattu).length;

  const tiedosto = teePdf('Pakkauslista',
    `${pvm} klo ${kaksi(nyt.getHours())}.${kaksi(nyt.getMinutes())}  ·  Pakattu ${pakattu} / ${kaikki.length}`,
    ryhmat);
  const nimi = `Pakkauslista ${pvm}.pdf`;

  // Puhelimessa jakovalikko (tallennus, WhatsApp tms.), muuten tavallinen lataus.
  const pdf = new File([tiedosto], nimi, { type: 'application/pdf' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [pdf] })) {
    try { await navigator.share({ files: [pdf], title: nimi }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(tiedosto);
  const a = document.createElement('a');
  a.href = url;
  a.download = nimi;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// --- Vahvistus ---
// Oma ikkuna selaimen confirm()-ikkunan sijaan: kaikki selaimet (esim. sovellusten sisäiset)
// eivät näytä confirm()-ikkunaa, jolloin toiminto ei tekisi mitään.

const vahvistus = $('vahvistus');
let vahvistettu = null;

function vahvista(teksti, nappi, toiminto, vaarallinen = false) {
  $('vahvistus-teksti').textContent = teksti;
  const ok = $('vahvistus-ok');
  ok.textContent = nappi;
  ok.className = vaarallinen ? 'vaarallinen' : 'ensisijainen';
  vahvistettu = toiminto;
  vahvistus.showModal();
}

$('vahvistus-ok').addEventListener('click', () => {
  const toiminto = vahvistettu;
  vahvistettu = null;
  vahvistus.close();
  if (toiminto) toiminto();
});
$('vahvistus-peru').addEventListener('click', () => vahvistus.close());
vahvistus.addEventListener('click', e => { if (e.target === vahvistus) vahvistus.close(); });
vahvistus.addEventListener('close', () => { vahvistettu = null; });

// --- Pitkä painallus: tavaran siirto toiseen kategoriaan ---

function pitkaPainallus(el, toiminto) {
  let ajastin = null, x = 0, y = 0;
  const peru = () => { clearTimeout(ajastin); ajastin = null; };
  el.addEventListener('pointerdown', e => {
    x = e.clientX; y = e.clientY;
    delete el.dataset.pitka;
    peru();
    ajastin = setTimeout(() => {
      ajastin = null;
      el.dataset.pitka = '1';   // estää samaa painallusta merkitsemästä tavaraa pakatuksi
      toiminto();
    }, 500);
  });
  el.addEventListener('pointermove', e => {
    if (Math.abs(e.clientX - x) > 10 || Math.abs(e.clientY - y) > 10) peru();
  });
  el.addEventListener('pointerup', peru);
  el.addEventListener('pointercancel', peru);
  el.addEventListener('pointerleave', peru);
  el.addEventListener('contextmenu', e => e.preventDefault());
}

// --- Kategorian valinta (lomakkeen kohde tai tavaran siirto) ---

const valinta = $('valinta');

function valitseKategoria(otsikkoTeksti, nykyinen, valittu) {
  $('valinta-otsikko').textContent = otsikkoTeksti;
  const napit = $('valinta-napit');
  napit.textContent = '';
  const lisaaNappi = (teksti, kid, toiminto) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = teksti;
    if (kid !== undefined) variTyyli(b, kid);
    if (kid !== undefined && kid === nykyinen) b.className = 'valittu';
    b.addEventListener('click', () => { valinta.close(); toiminto(); });
    napit.append(b);
  };
  for (const [kid, k] of jarjestetytKategoriat()) lisaaNappi(k.nimi, kid, () => valittu(kid));
  lisaaNappi('+ Uusi kategoria', undefined, () => avaaKategoria(null, valittu));
  valinta.showModal();
}

$('valinta-peru').addEventListener('click', () => valinta.close());
valinta.addEventListener('click', e => { if (e.target === valinta) valinta.close(); });

kohdeNappi.addEventListener('click', () => {
  valitseKategoria('Lisää kategoriaan', kohde, kid => { kohde = kid; piirra(); });
});

function siirraTavara(tid, t) {
  valitseKategoria('Siirrä: ' + t.nimi, kategoriaOf(t), kid => {
    if (kid !== kategoriaOf(t)) muokkaa({ ['tuotteet.' + tid]: { ...t, kategoria: kid } });
  });
}

// --- Kategorian luonti, nimen muutos ja poisto ---

const kategoriaikkuna = $('kategoriaikkuna');
const kategorianimi = $('kategorianimi');
let muokattava = null;   // muokattavan kategorian tunnus, null = uusi
let kunLuotu = null;     // uuden kategorian jälkeen kutsuttava (esim. tavaran siirto siihen)

function avaaKategoria(kid, jalkeen = null) {
  muokattava = kid;
  kunLuotu = jalkeen;
  $('kategoriaikkuna-otsikko').textContent = kid ? 'Muokkaa kategoriaa' : 'Uusi kategoria';
  kategorianimi.value = kid ? kategoriat[kid].nimi : '';
  $('kategoria-poista').hidden = !kid;
  kategoriaikkuna.showModal();
  kategorianimi.focus();
}

function vapaaVari() {
  const kaytossa = jarjestetytKategoriat().map(([, k]) => k.vari);
  const vapaa = VARIT.findIndex((_, i) => !kaytossa.includes(i));
  return vapaa >= 0 ? vapaa : kaytossa.length % VARIT.length;
}

$('kategorialomake').addEventListener('submit', e => {
  e.preventDefault();
  const nimi = kategorianimi.value.trim().slice(0, 40);
  if (!nimi) return kategorianimi.focus();
  kategoriaikkuna.close();
  if (muokattava) {
    if (kelpaa(kategoriat[muokattava]) && kategoriat[muokattava].nimi !== nimi) {
      muokkaa({ ['kategoriat.' + muokattava]: { ...kategoriat[muokattava], nimi } });
    }
    return;
  }
  const kid = 'k' + heksa();
  const k = { nimi, vari: vapaaVari(), luotu: Date.now() };
  kohde = kid;
  if (luonnos) tallennaLuonnos({ kategoriat: { [kid]: k }, tuotteet: {} });
  else muokkaa({ ['kategoriat.' + kid]: k });
  // Paikallinen muutos näkyy heti, joten uutta kategoriaa voi käyttää saman tien.
  if (kunLuotu) { kategoriat = { ...kategoriat, [kid]: k }; kunLuotu(kid); }
});

$('kategoria-peru').addEventListener('click', () => kategoriaikkuna.close());
kategoriaikkuna.addEventListener('click', e => { if (e.target === kategoriaikkuna) kategoriaikkuna.close(); });

$('kategoria-poista').addEventListener('click', () => {
  const kid = muokattava;
  const tavarat = Object.keys(tuotteet).filter(tid => kelpaa(tuotteet[tid]) && tuotteet[tid].kategoria === kid);
  const kysymys = tavarat.length
    ? `Poistetaanko kategoria ${kategoriat[kid].nimi} ja sen ${tavarat.length} tavaraa?`
    : `Poistetaanko kategoria ${kategoriat[kid].nimi}?`;
  kategoriaikkuna.close();
  vahvista(kysymys, 'Poista', () => poistaListalta(tavarat, [kid]), true);
});

// --- Muutokset ---
// Kirjoituksia ei odoteta: Firestore näyttää muutoksen heti ja lähettää sen,
// kun yhteys toimii (myös sovelluksen uudelleenkäynnistyksen jälkeen).

// Jokainen listan muutos päivittää samalla kirjoituksella myös listan merkinnän
// vanhenemisluettelossa (vain muokkausaika, ei sisältöä). Kuukausisiivous löytää sen avulla
// vanhentuneet listat (ks. siivous.js ja firestore.rules).
const merkintaRef = () => doc(tietokanta(listaId), 'vanhenemiset', listaId);

function kirjoita(muutos) {
  const era = writeBatch(tietokanta(listaId));
  muutos(era);
  return era.commit();
}

function muokkaa(kentat) {
  kirjoita(era => {
    era.update(listaRef(), { ...kentat, muokattu: serverTimestamp() });
    era.set(merkintaRef(), { muokattu: serverTimestamp() });
  }).catch(virhe);
}

// Kun listalta poistetaan viimeinenkin tavara ja kategoria, lista päättyy ja poistetaan.
function poistaListalta(tidt, kidt = []) {
  const tavaroita = Object.keys(tuotteet).some(tid => !tidt.includes(tid));
  const kategorioita = Object.keys(kategoriat).some(kid => !kidt.includes(kid));
  if (!tavaroita && !kategorioita) {
    if (luonnos) return;
    kirjoita(era => { era.delete(listaRef()); era.delete(merkintaRef()); }).catch(virhe);
    return paattyi();
  }
  muokkaa(Object.fromEntries([
    ...tidt.map(tid => ['tuotteet.' + tid, deleteField()]),
    ...kidt.map(kid => ['kategoriat.' + kid, deleteField()]),
  ]));
}

// Luonnos tallennetaan, kun siihen lisätään ensimmäinen kategoria tai tavara.
function tallennaLuonnos(alku) {
  const uusi = { ...alku, muokattu: serverTimestamp() };
  const id = listaId;
  tallentamatta = id;
  kirjoita(era => {
    era.set(listaRef(), uusi);
    era.set(merkintaRef(), { muokattu: serverTimestamp() });
  })
    .then(() => { if (tallentamatta === id) tallentamatta = null; })
    .catch(e => { if (tallentamatta === id) tallentamatta = null; virhe(e); });
  asetaLuonnos(null);
  avaa(listaId);
}

lomake.addEventListener('submit', e => {
  e.preventDefault();
  if (!listaId) return;
  const nimi = kentta.value.trim().slice(0, 100);
  // Tyhjällä kentällä +-nappi vie kursorin kenttään, jotta tavaran voi kirjoittaa.
  if (!nimi) { kentta.value = ''; kentta.focus(); return; }
  kentta.value = '';
  const tid = 't' + heksa();
  const tuote = { nimi, pakattu: false, luotu: Date.now() };
  if (kohde) tuote.kategoria = kohde;
  if (luonnos) tallennaLuonnos({ tuotteet: { [tid]: tuote }, kategoriat: {} });
  else muokkaa({ ['tuotteet.' + tid]: tuote });
});

$('aloita-uusi').addEventListener('click', () => aloitaLuonnos());
$('uusi-lista').addEventListener('click', () => aloitaLuonnos());

// --- Jakaminen ---

jaa.addEventListener('click', async () => {
  const url = location.origin + location.pathname + '#' + listaId;
  const puhelin = matchMedia('(pointer: coarse)').matches;
  if (puhelin && navigator.share) {
    try { await navigator.share({ title: 'Pakkauslista', url }); } catch {}
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    naytaIlmoitus('Linkki kopioitu');
  } catch {
    // Leikepöytä ei ole käytettävissä (esim. sovellusten sisäiset selaimet):
    // näytetään linkki omassa ikkunassa, josta sen voi kopioida.
    naytaLinkki(url);
  }
});

const linkkiIkkuna = $('linkki-ikkuna'), linkki = $('linkki');

function naytaLinkki(url) {
  linkki.value = url;
  linkkiIkkuna.showModal();
  linkki.focus();
  linkki.select();
}

$('linkki-kopioi').addEventListener('click', async () => {
  linkki.focus();
  linkki.select();
  let onnistui = false;
  try { await navigator.clipboard.writeText(linkki.value); onnistui = true; } catch {
    try { onnistui = document.execCommand('copy'); } catch {}
  }
  if (onnistui) {
    linkkiIkkuna.close();
    naytaIlmoitus('Linkki kopioitu');
  } else {
    naytaIlmoitus('Kopioi linkki kentästä');
  }
});
$('linkki-sulje').addEventListener('click', () => linkkiIkkuna.close());
linkkiIkkuna.addEventListener('click', e => { if (e.target === linkkiIkkuna) linkkiIkkuna.close(); });

let ilmoitusAjastin;
function naytaIlmoitus(teksti) {
  ilmoitus.textContent = teksti;
  ilmoitus.hidden = false;
  clearTimeout(ilmoitusAjastin);
  ilmoitusAjastin = setTimeout(() => { ilmoitus.hidden = true; }, 2500);
}

// --- Versio ---
// Versio = käytössä olevan version julkaisuhetki. GitHub Pages antaa jokaiselle tiedostolle
// julkaisuhetken Last-Modified-otsakkeeksi. Luetaan ensin service workerin välimuistista.
async function naytaVersio() {
  const osoite = new URL('app.js', location.href).href;
  let vastaus = null;
  try { vastaus = self.caches && await caches.match(osoite); } catch {}
  if (!vastaus) {
    try { vastaus = await fetch(osoite, { method: 'HEAD' }); } catch {}
  }
  const aika = new Date(vastaus && vastaus.headers.get('Last-Modified'));
  if (isNaN(aika)) return;
  const kaksi = n => String(n).padStart(2, '0');
  $('versio').textContent = `Versio ${aika.getDate()}.${aika.getMonth() + 1}.${aika.getFullYear()} `
    + `${kaksi(aika.getHours())}.${kaksi(aika.getMinutes())}`;
}

// --- Näkyvä alue ---
// Sovelluksen korkeus seuraa näkyvää aluetta (selainpalkki, näppäimistö), jotta Uusi tavara -kenttä
// on aina näkyvissä listan alla eikä peitä listan alinta tavaraa (ks. style.css, --nakyva).
if (window.visualViewport) {
  const paivitaKorkeus = () => {
    const korkeus = visualViewport.height * visualViewport.scale;
    document.documentElement.style.setProperty('--nakyva', korkeus + 'px');
    if (window.scrollY) window.scrollTo(0, 0);
  };
  visualViewport.addEventListener('resize', paivitaKorkeus);
  visualViewport.addEventListener('scroll', paivitaKorkeus);
  paivitaKorkeus();
}

const paivitaYhteys = () => { offline.hidden = navigator.onLine; };
addEventListener('online', paivitaYhteys);
addEventListener('offline', paivitaYhteys);
paivitaYhteys();

// --- Käynnistys ---

// Perusosoite näyttää aina aloitussivun, linkki (#tunnus) avaa listan suoraan.
function kaynnista() {
  const id = location.hash.slice(1);
  if (!id) return naytaAloitus();
  if (!kelpaaId(id)) { lopetaKuuntelu(); listaId = null; return paattyi(); }
  if (id !== listaId) avaa(id);
}

addEventListener('hashchange', kaynnista);

kaynnista();
naytaVersio();
setTimeout(() => siivoaVanhat(() => listaId), 3000);
// Kuukausisiivous taustalla, kun sovellus on jo käytössä. Epäonnistuessa seuraava avaus yrittää uudelleen.
setTimeout(() => kuukausisiivous().catch(() => {}), 5000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
