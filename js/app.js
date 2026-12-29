/* Meu Financeiro: lógica do app (sem dependências, exceto SheetJS para planilhas).
   Os dados ficam só no navegador (localStorage). As funções puras estão em lib.js (window.FinLib). */
const { fmt, pct, escapeHtml, pad2, todayISO, curMonth, shiftMonth, monthLabel, monthShort, normalizeImportText,
        parseImportNumber, parseImportDate, monthlyTotals, matchesSearch, backupStatus,
        dayLabel, groupByDay, categoryTotals, monthSummary, installmentSchedule, subscriptions, dataWarnings, recategorize,
        applyCategoryToSimilar, fixCartaoCategory, applyToInstallments, rendimentoLiquido, guardadoNoMes, daysBetween, splitInstallments, isNeutral, parseInstallment, ruleKey, guessCategory, importSanity, accountBalance, cardSummary, fixInstallmentDates, suggestFatura, neutralSummary, NEUTRAL_CATEGORIES, merchantKey, entitiesOf, belongsTo, entityConfig, accountsOverview, cardsOverview, defaultEntities, reserveValue, parseCdiSeries, benefitsOverview, entityLabel, kindOf, cofresOf, cofreOf, cofresOverview } = FinLib;

let transactions = [];
let editingId = null;
let pendingDeleteId = null;
let pendingImport = [];
let pendingUpdates = []; // lançamentos que já existem e vão ganhar a etiqueta da fatura
let pendingRestore = null;
let firstUseMonthValue = null; // mantido só para compatibilidade com backups antigos
let selectedMonth = curMonth();
let tipoFilter = '';
let viewFilter = ''; // '', 'conta', 'cartao', 'beneficio' ou 'neutros'
let tombstones = {}; // lançamentos apagados (para a sincronização saber que foram apagados)
let configUpdatedAt = 0;
let configStamps = {}; // quando cada campo da configuração mudou (para mesclar dois aparelhos campo a campo)
let categoryRules = {}; // categorias que o Dhiego ensinou: { 'Saída:padaria joao': 'Alimentação' }

// Valores iniciais fictícios: o app não traz dados reais de ninguém.
const DEFAULT_CONFIG = {
  salario:3200, dias:22, vr:28, vt:12, faculdade:650, celular:180, parcelasRestantes:8, cartao:800,
  investAlvo:300, metaReserva:10000, metaPatrim:100000, reservaAtual:0, metas:{},
  reservaData:'', reservaCdi:130, cdiAnual:13.65,
  saldoInicial:0, saldoData:'', cartaoLimite:0, cartaoFecha:0, cartaoVence:0, faturasPagas:{}
};
let config = {...DEFAULT_CONFIG};
const STORAGE_KEY = 'meu-financeiro-v1';

const $ = id => document.getElementById(id);
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const sum = (list, fn) => list.reduce((total, item) => total + fn(item), 0);

function ensureEntities(){
  if(!(Array.isArray(config.contas) && config.contas.length)){
    const ents = defaultEntities(config);
    const pagas = {};
    Object.entries(config.faturasPagas||{}).forEach(([k,v])=>{ pagas[k.includes('|') ? k : 'cartao1|'+k] = v; });
    config = {...config, contas: ents, faturasPagas: pagas};
  }
  // Dinheiro em espécie tem saldo próprio (carteira) e não mexe na conta do banco. Começa hoje, em zero.
  if(!config.contas.some(e=>e && e.tipo==='dinheiro'))
    config = {...config, contas: [...config.contas, {id:'carteira1', nome:'Carteira', tipo:'dinheiro', saldoInicial:0, saldoData: todayISO(), saldoEm: Date.now()}]};
}

// Cofres: na primeira vez, a reserva antiga vira o cofre "Reserva de emergência". Cofre sem data começa hoje.
function ensureReserva(){
  if(!config.parcelasDesde) config = {...config, parcelasDesde: curMonth()};
  if(!config.reservaData) config = {...config, reservaData: todayISO()};
  if(!(Number(config.reservaCdi)>0)) config = {...config, reservaCdi: 130};
  const cofres = cofresOf(config);
  if(!Array.isArray(config.cofres) || !config.cofres.length || cofres.some(c=>!c.data || c.iof===undefined))
    config = {...config, cofres: cofres.map(c=>({...c, data: c.data || todayISO(), cdi: Number(c.cdi)>0 ? c.cdi : 130, iof: c.iof===true}))};
}

function loadLocalState(){
  try{
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)||'null');
    if(!saved) return;
    if(saved.config) config = {...config, ...saved.config};
    if(Array.isArray(saved.transactions)) transactions = saved.transactions;
    if(saved.firstUseMonth) firstUseMonthValue = saved.firstUseMonth;
    if(saved.rules && typeof saved.rules==='object') categoryRules = saved.rules;
    if(saved.tombstones && typeof saved.tombstones==='object') tombstones = saved.tombstones;
    if(saved.configUpdatedAt) configUpdatedAt = saved.configUpdatedAt;
    ensureEntities(); ensureReserva();
    configStamps = saved.configStamps && typeof saved.configStamps==='object' ? saved.configStamps : FinSync.stampsOf({config, configUpdatedAt});
  }catch(e){ console.warn('Não foi possível ler os dados locais', e); }
}
// Cada lançamento guarda u (quando mudou) e apagar deixa uma "lápide": é isso que permite mesclar dois aparelhos.
let snapTx = new Map(), snapCfg = '', snapRules = '';
const sigOf = t => { const {u, ...rest} = t; return JSON.stringify(rest); };
function resetSnapshots(){ snapTx = new Map(transactions.map(t=>[t.id, sigOf(t)])); snapCfg = JSON.stringify(config); snapRules = JSON.stringify(categoryRules); }
function stampChanges(){
  const now = Date.now(), ids = new Set();
  transactions.forEach(t=>{ ids.add(t.id); if(snapTx.get(t.id)!==sigOf(t)) t.u = now; });
  for(const id of snapTx.keys()) if(!ids.has(id) && !String(id).startsWith('demo_')) tombstones[id] = now;
  if(JSON.stringify(config)!==snapCfg){ configUpdatedAt = now; configStamps = FinSync.stampConfig(JSON.parse(snapCfg||'{}'), config, configStamps, now); }
  resetSnapshots();
}
function persistRaw(){
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify({config,transactions,firstUseMonth:firstUseMonthValue,rules:categoryRules,tombstones,configUpdatedAt,configStamps})); }
  catch(e){ console.warn('Não foi possível salvar os dados locais', e); }
}
function saveLocalState(){
  stampChanges(); persistRaw();
  if(typeof scheduleSync==='function') scheduleSync();
}

function showToast(message, ms=2200){
  toast.textContent = message; toast.classList.add('show');
  clearTimeout(showToast.timer); showToast.timer = setTimeout(()=>toast.classList.remove('show'), ms);
}

// ---- Categorias: ícone e cor ----
const CATS = {
  'Salário':['💼','#0e9f6e'], 'VR':['🍽️','#f59e0b'], 'VT':['🚌','#0ea5e9'], 'Moradia':['🏠','#8b5cf6'],
  'Faculdade':['🎓','#6366f1'], 'Celular':['📱','#64748b'], 'Cartão':['💳','#ef4444'], 'Lazer':['🎬','#ec4899'], 'Assinaturas':['🔁','#0ea5e9'],
  'Investimentos':['📈','#10b981'], 'Reserva':['🛡️','#14b8a6'], 'Transporte':['🚗','#f97316'],
  'Alimentação':['🛒','#eab308'], 'Outros':['🧾','#94a3b8'],
  'Saúde':['💊','#06b6d4'], 'Compras':['🛍️','#d946ef'], 'Taxas e impostos':['🏛️','#78716c'], 'Transferências':['🔁','#64748b'],
  'Rendimentos':['🪙','#22c55e'], 'Fatura paga':['💳','#94a3b8'], 'Transferência própria':['↔️','#94a3b8'], 'Resgate':['🏦','#94a3b8']
};
function catMeta(category){
  if(CATS[category]) return {emoji:CATS[category][0], color:CATS[category][1]};
  const palette = ['#0ea5e9','#8b5cf6','#f97316','#14b8a6','#ec4899','#eab308'];
  let hash = 0;
  for(const ch of String(category)) hash = (hash*31 + ch.charCodeAt(0)) >>> 0;
  return {emoji:'🧾', color:palette[hash % palette.length]};
}

// ---- Folhas e diálogos ----
function closeOnBackdrop(dialog){
  dialog.addEventListener('click', e=>{
    if(e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) dialog.close();
  });
}
[transactionModal, moreSheet, reservaModal, deleteModal, clearModal, restoreModal, syncSheet, outrosSheet].forEach(closeOnBackdrop);

// ---- Navegação ----
function goTab(name){
  document.querySelectorAll('.navBtn[data-tab]').forEach(b=>b.classList.toggle('active', b.dataset.tab===name));
  document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active', v.id==='view-'+name));
  window.scrollTo({top:0});
}
document.querySelectorAll('.navBtn[data-tab]').forEach(b=>b.addEventListener('click', ()=>goTab(b.dataset.tab)));
linkAllTx.addEventListener('click', ()=>goTab('lanc'));

function setMonth(month){
  if(!month) return;
  selectedMonth = month;
  controlMes.value = month;
  populateFilters();
  fMes.value = month;
  render();
}
btnPrevMonth.addEventListener('click', ()=>setMonth(shiftMonth(selectedMonth,-1)));
btnNextMonth.addEventListener('click', ()=>setMonth(shiftMonth(selectedMonth,1)));
controlMes.addEventListener('change', ()=>setMonth(controlMes.value));
controlMes.addEventListener('click', ()=>{ try{ controlMes.showPicker && controlMes.showPicker(); }catch(e){} });

// ---- Lançamento: criar, editar, excluir ----
// Categorias de cada tipo: saída não oferece "Salário" e entrada não oferece "Moradia".
const CAT_SAIDA = ['Assinaturas','Alimentação','Transporte','Moradia','Saúde','Compras','Lazer','Faculdade','Celular','Taxas e impostos','Transferências','Investimentos','Reserva','Fatura paga','Transferência própria','Outros'];
const CAT_ENTRADA = ['Salário','VR','VT','Rendimentos','Transferências','Resgate','Transferência própria','Outros'];
function setTipo(value){
  tipo.value = value;
  const atual = categoria.value, lista = value==='Entrada' ? CAT_ENTRADA : CAT_SAIDA;
  categoria.innerHTML = lista.map(c=>`<option>${escapeHtml(c)}</option>`).join('');
  categoria.value = lista.includes(atual) ? atual : (value==='Entrada' ? 'Salário' : 'Alimentação');
  segTipo.querySelectorAll('button').forEach(b=>b.classList.toggle('on', b.dataset.v===value));
  if(typeof updateParcelas==='function' && typeof rowParcelas!=='undefined') updateParcelas();
  if(typeof fillCofreSelect==='function' && typeof rowCofre!=='undefined') fillCofreSelect(rowCofre.hidden ? '' : cofreSel.value);
  if(typeof rowParcelas!=='undefined') ajustaForma();
}
const DEFAULT_CAT = {'Saída':'Alimentação', 'Entrada':'Salário'};
segTipo.querySelectorAll('button').forEach(b=>b.addEventListener('click', ()=>{
  const other = b.dataset.v==='Entrada' ? 'Saída' : 'Entrada';
  if(!editingId && categoria.value===DEFAULT_CAT[other]) categoria.value = DEFAULT_CAT[b.dataset.v];
  setTipo(b.dataset.v);
}));

let categoriaTouched = false;
const r2ms = msg => msg.length>40 ? 4200 : 2200;
categoria.addEventListener('change', ()=>{ categoriaTouched = true; });
desc.addEventListener('input', ()=>{
  if(editingId || categoriaTouched) return;
  const guess = guessCategory(desc.value, tipo.value, '', categoryRules);
  if(guess!=='Outros' && [...categoria.options].some(o=>o.value===guess)){ categoria.value = guess; ajustaForma(); fillCofreSelect(); }
});

// ---- Conta ou cartão do lançamento ----
function fillContaSelect(conta, cartao){
  const ents = entitiesOf(config), kind = kindOf({forma:forma.value}, ents);
  const peers = ents.filter(e=>e.tipo===kind);
  rowConta.hidden = peers.length<2;
  lbConta.textContent = kind==='cartao' ? 'Cartão' : kind==='beneficio' ? 'Saldo do benefício' : kind==='dinheiro' ? 'Carteira' : 'Conta';
  contaSel.innerHTML = peers.map(e=>`<option value="${escapeHtml(e.id)}">${escapeHtml(entityLabel(e))}</option>`).join('');
  contaSel.value = peers.some(p=>p.id===conta) ? conta : peers[0].id;
  const cards = ents.filter(e=>e.tipo==='cartao');
  rowCartaoFatura.hidden = !(categoria.value==='Fatura paga' && cards.length>1);
  cartaoSel.innerHTML = cards.map(e=>`<option value="${escapeHtml(e.id)}">${escapeHtml(e.nome)}</option>`).join('');
  cartaoSel.value = cards.some(c=>c.id===cartao) ? cartao : cards[0].id;
}
forma.addEventListener('change', ()=>fillContaSelect(contaSel.value, cartaoSel.value));
// Compra parcelada no crédito (só ao criar): o valor digitado é o total da compra.
parcelasSel.innerHTML = Array.from({length:24},(_,i)=>`<option value="${i+1}">${i===0?'À vista':(i+1)+'×'}</option>`).join('');
function updateParcelas(){
  rowFaturaAlvo.hidden = forma.value!=='Crédito';
  rowParcelas.hidden = forma.value!=='Crédito' || Boolean(editingId) || tipo.value!=='Saída';
  if(rowParcelas.hidden) parcelasSel.value = '1';
  const n = Number(parcelasSel.value)||1, v = parseFloat(valor.value);
  parcelasHint.hidden = rowParcelas.hidden || n<2 || isNaN(v);
  if(!parcelasHint.hidden) parcelasHint.textContent = `${n}× de ${fmt(v/n)}, uma em cada fatura a partir desta. O valor é o total da compra.`;
}
forma.addEventListener('change', updateParcelas);
parcelasSel.addEventListener('change', updateParcelas);
valor.addEventListener('input', updateParcelas);
const CAT_COFRE = ['Reserva','Investimentos','Resgate'];
// Lançamento novo começa no último cofre que você escolheu para aquela categoria (guardado só neste aparelho)
const ULTIMO_COFRE_KEY = 'meu-financeiro-ultimo-cofre';
function ultimoCofre(){ try{ return JSON.parse(localStorage.getItem(ULTIMO_COFRE_KEY)||'{}') || {}; }catch(e){ return {}; } }
function lembraCofre(cat, id){ try{ localStorage.setItem(ULTIMO_COFRE_KEY, JSON.stringify({...ultimoCofre(), [cat]: id})); }catch(e){ /* sem espaço: tudo bem */ } }
function fillCofreSelect(cofreId){
  const cofres = cofresOf(config);
  rowCofre.hidden = !(CAT_COFRE.includes(categoria.value) && cofres.length>1);
  cofreSel.innerHTML = cofres.map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.nome)}</option>`).join('');
  const ultimo = !cofreId && !editingId ? ultimoCofre()[categoria.value] : '';
  cofreSel.value = cofreOf({cofre: cofreId || ultimo, categoria:categoria.value}, cofres).id;
}
categoria.addEventListener('change', ()=>fillCofreSelect(rowCofre.hidden ? '' : cofreSel.value));
categoria.addEventListener('change', ()=>fillContaSelect(contaSel.value, cartaoSel.value));
// A categoria puxa a forma certa: VR/VT recebidos caem no cartão benefício; pagar fatura, guardar no cofre ou
// transferir entre contas próprias não é compra no crédito.
// 'Transferência própria' fica fora: Pix no crédito pra outra conta própria é lançamento no crédito (com fatura escolhida).
const SEM_CREDITO = ['Fatura paga','Reserva','Investimentos','Resgate'];
// Guardar, resgatar e pagar fatura não se faz no crédito
function travaCredito(){
  const op = [...forma.options].find(o=>o.value==='Crédito');
  if(op) op.disabled = SEM_CREDITO.includes(categoria.value) && forma.value!=='Crédito';
}
function ajustaForma(){
  const c = categoria.value, antes = forma.value;
  if(tipo.value==='Entrada' && ['VR','VT'].includes(c) && entitiesOf(config).some(e=>e.tipo==='beneficio')) forma.value = 'Benefício';
  else if(SEM_CREDITO.includes(c) && forma.value==='Crédito') forma.value = 'Pix';
  travaCredito();
  if(forma.value!==antes){ fillContaSelect(contaSel.value, cartaoSel.value); updateParcelas(); }
}
categoria.addEventListener('change', ajustaForma);

function openForm(){
  editingId = null; categoriaTouched = false; form.reset(); setTipo('Saída'); categoria.value = DEFAULT_CAT['Saída']; pago.value = 'Sim'; assinatura.value = ''; data.value = todayISO();
  modalTitle.textContent = 'Novo lançamento'; btnSubmit.textContent = 'Salvar lançamento'; btnDeleteTx.hidden = true;
  fillContaSelect(); fillCofreSelect(); updateParcelas(); travaCredito();
  transactionModal.showModal();
  setTimeout(()=>valor.focus(), 60);
}
btnOpenForm.addEventListener('click', openForm);
btnWelcomeAdd.addEventListener('click', openForm);
btnCloseForm.addEventListener('click', ()=>transactionModal.close());

function startEdit(id){
  const t = transactions.find(x=>x.id===id); if(!t) return;
  editingId = id;
  data.value = t.data||'';
  setTipo(t.tipo==='Entrada' ? 'Entrada' : 'Saída');
  if(![...categoria.options].some(o=>o.value===t.categoria)) categoria.add(new Option(t.categoria));
  categoria.value = t.categoria; desc.value = t.descricao;
  valor.value = t.valor; forma.value = t.forma; pago.value = t.pago; assinatura.value = t.assinatura ? 'sim' : ''; faturaAlvo.value = t.faturaAlvo || '';
  btnSubmit.textContent = 'Salvar alterações'; btnDeleteTx.hidden = false;
  modalTitle.textContent = 'Editar lançamento'; fillContaSelect(t.conta, t.cartao); fillCofreSelect(t.cofre); updateParcelas(); travaCredito(); transactionModal.showModal();
}
btnDeleteTx.addEventListener('click', ()=>{
  if(!editingId) return;
  pendingDeleteId = editingId;
  transactionModal.close();
  deleteModal.showModal();
});
btnCancelDelete.addEventListener('click', ()=>{ pendingDeleteId = null; deleteModal.close(); });
btnConfirmDelete.addEventListener('click', ()=>{
  if(!pendingDeleteId) return;
  const id = pendingDeleteId; pendingDeleteId = null; deleteModal.close();
  const t = transactions.find(x=>x.id===id);
  const irmas = t && t.parcelaDe ? transactions.filter(x=>x.parcelaDe===t.parcelaDe && x.id!==id) : [];
  if(irmas.length && window.confirm(`Esta é uma parcela de uma compra parcelada. Excluir também as outras ${irmas.length} parcelas?`)){
    transactions = transactions.filter(x=>x.parcelaDe!==t.parcelaDe); saveLocalState(); render();
    showToast(`Compra excluída (${irmas.length+1} parcelas)`); return;
  }
  removeTransaction(id); showToast('Lançamento excluído');
});

function addTransaction(t){
  t.id = 'tx_' + Date.now() + '_' + Math.random().toString(36).slice(2,7);
  transactions.push(t); saveLocalState(); render();
}
function updateTransaction(id, t){
  const idx = transactions.findIndex(x=>x.id===id); if(idx<0) return;
  t.id = id; transactions[idx] = t; saveLocalState(); render();
}
function removeTransaction(id){
  transactions = transactions.filter(t=>t.id!==id); saveLocalState(); render();
}

form.addEventListener('submit', e=>{
  e.preventDefault();
  const d = desc.value.trim(); const v = parseFloat(valor.value);
  if(!d || isNaN(v)) return;
  const prev = editingId ? transactions.find(x=>x.id===editingId) : null;
  const payload = { ...(prev||{}), descricao:d, valor:v, tipo:tipo.value, categoria:categoria.value, forma:forma.value,
    pago:pago.value, data: data.value || todayISO() };
  if(tipo.value==='Saída' && assinatura.value==='sim') payload.assinatura = true; else delete payload.assinatura;
  if(forma.value==='Crédito' && /^\d{4}-(0[1-9]|1[0-2])$/.test(faturaAlvo.value)) payload.faturaAlvo = faturaAlvo.value; else delete payload.faturaAlvo;
  if(!rowConta.hidden) payload.conta = contaSel.value;
  if(!rowCofre.hidden){ payload.cofre = cofreSel.value; lembraCofre(payload.categoria, cofreSel.value); } else if(!CAT_COFRE.includes(payload.categoria)) delete payload.cofre;
  if(!rowCartaoFatura.hidden) payload.cartao = cartaoSel.value; else if(payload.categoria!=='Fatura paga') delete payload.cartao;
  if((prev && (prev.manual || prev.categoria!==payload.categoria)) || (!prev && categoriaTouched)) payload.manual = true; // categoria escolhida por você: o Reanalisar não mexe
  if(editingId){
    const old = transactions.find(x=>x.id===editingId);
    const id = editingId;
    updateTransaction(id, payload); editingId = null;
    let msg = 'Lançamento atualizado ✓';
    // parcela de compra parcelada: oferece levar a mudança para as outras parcelas
    const rp = applyToInstallments(transactions, old, {...payload, id});
    if(rp.changed && window.confirm(`Esta é uma parcela de uma compra parcelada. Aplicar a mudança também nas outras ${rp.changed} parcelas? (data e "pago" continuam os de cada uma)`)){
      transactions = rp.transactions; saveLocalState(); render(); msg += ` · mais ${rp.changed} parcela(s)`;
    }
    if(old && old.categoria!==payload.categoria){
      const key = ruleKey(d, payload.tipo);
      if(key.length>8) categoryRules = {...categoryRules, [key]:payload.categoria};
      const r = applyCategoryToSimilar(transactions, {...payload, id}, payload.categoria);
      if(r.changed){ transactions = r.transactions; msg += ` · "${payload.categoria}" aplicada a mais ${r.changed} parecido(s)`; }
      saveLocalState(); render();
    }
    showToast(msg, r2ms(msg));
  }
  else if(!rowParcelas.hidden && Number(parcelasSel.value)>1){
    const n = Number(parcelasSel.value), grupo = 'p_'+Date.now().toString(36);
    splitInstallments(payload, n, grupo).forEach((p,i)=>{ p.id = 'tx_' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2,6); transactions.push(p); });
    saveLocalState(); render(); showToast(`Compra lançada em ${n} parcelas ✓`);
  }
  else { addTransaction(payload); showToast('Lançamento salvo ✓'); }
  transactionModal.close();
});

// ---- Reserva ----
// ---- CDI do Banco Central (série 12: taxa diária). Só datas vão na consulta; nada pessoal sai do aparelho. ----
const CDI_KEY = 'meu-financeiro-cdi';
let cdiRates = {};
try{ cdiRates = (JSON.parse(localStorage.getItem(CDI_KEY)||'null')||{}).rates || {}; }catch(e){ cdiRates = {}; }
const brDate = iso => iso.slice(8,10)+'/'+iso.slice(5,7)+'/'+iso.slice(0,4);
async function refreshCdi(){
  try{
    const hoje = todayISO();
    const cache = JSON.parse(localStorage.getItem(CDI_KEY)||'null');
    // Pede pelo menos os últimos 10 dias: a taxa de hoje só sai no dia seguinte, e um intervalo sem taxa nenhuma
    // volta como erro (404); assim sempre vem a última taxa publicada, em vez da estimativa anual.
    const d10 = new Date(); d10.setDate(d10.getDate()-10);
    const dezDias = `${d10.getFullYear()}-${pad2(d10.getMonth()+1)}-${pad2(d10.getDate())}`;
    const datas = [...cofresOf(config).map(c=>c.data).filter(Boolean), dezDias].sort();
    const inicio = datas[0] < hoje ? datas[0] : hoje;
    if(cache && cache.fetchedAt===hoje && cache.from<=inicio) return;
    const url = `https://api.bcb.gov.br/dados/serie/bcdata.sgs.12/dados?formato=json&dataInicial=${brDate(inicio)}&dataFinal=${brDate(hoje)}`;
    const res = await fetch(url, {cache:'no-store', referrerPolicy:'no-referrer'});
    if(!res.ok) return;
    const novas = parseCdiSeries(await res.json());
    if(!Object.keys(novas).length) return;
    cdiRates = {...cdiRates, ...novas};
    localStorage.setItem(CDI_KEY, JSON.stringify({rates:cdiRates, fetchedAt:hoje, from:inicio}));
    render();
  }catch(e){ /* sem internet: usa a última taxa guardada ou a taxa anual de reserva */ }
}
function cofresAgora(){ return cofresOverview(transactions, config, todayISO(), cdiRates); }
const dd2 = iso => iso.slice(8,10)+'/'+iso.slice(5,7);
let cofreAberto = '';

function showReservaModal(id){
  const all = cofresAgora();
  const R = all.find(x=>x.cofre.id===id) || all[0];
  cofreAberto = R.cofre.id;
  const alvo = R.cofre.emergencia ? config.metaReserva : R.cofre.patrimonio ? config.metaPatrim : 0;
  const emerg = alvo>0;
  reservaTitle.textContent = R.cofre.nome;
  reservaModalValue.textContent = fmt(R.valor);
  reservaModalMeta.hidden = !emerg; reservaModalBar.parentElement.hidden = !emerg; reservaModalExtra.hidden = !emerg;
  if(emerg){
    const falta = Math.max(alvo-R.valor,0);
    const rawPct = R.valor/alvo;
    const meses = config.investAlvo>0 ? Math.ceil(falta/config.investAlvo) : null;
    reservaModalMeta.textContent = `de ${fmt(alvo)} · ${pct(Math.min(rawPct,1))} da meta`;
    reservaModalBar.style.width = `${Math.min(rawPct,1)*100}%`;
    reservaModalBar.classList.toggle('achieved',rawPct>=1);
    reservaModalExtra.textContent = falta>0
      ? (meses ? `Faltam ${fmt(falta)} (cerca de ${meses} ${meses===1?'mês':'meses'} guardando ${fmt(config.investAlvo)}/mês).` : `Faltam ${fmt(falta)}.`)
      : 'Meta atingida 🎉';
  }
  const d = R.from.slice(8,10)+'/'+R.from.slice(5,7)+'/'+R.from.slice(0,4);
  // Estimativa do líquido: IR (e IOF nos primeiros dias) só sobre o que rendeu desde o valor informado.
  const L = rendimentoLiquido(R.rendimento, daysBetween(R.from, todayISO()), R.cofre.isento, R.cofre.iof===true);
  const imposto = L.iof + L.ir;
  reservaModalConta.innerHTML = `<div><span>Valor em ${d}</span><b class="money">${fmt(R.base)}</b></div>`
    + `<div><span>Guardado depois</span><b class="money pos">+ ${fmt(R.aportes)}</b></div>`
    + (R.resgates ? `<div><span>Resgatado</span><b class="money neg">− ${fmt(R.resgates)}</b></div>` : '')
    + `<div><span>Rendeu (${pct(R.fator)} do CDI)</span><b class="money pos">+ ${fmt(R.rendimento)}</b></div>`
    + (imposto>0.004 ? `<div><span>IR estimado (${pct(L.aliquota)}${L.iof ? ' + IOF' : ''})</span><b class="money neg">− ${fmt(imposto)}</b></div>`
      + `<div class="liquido"><span>Se resgatar hoje (líquido)</span><b class="money">${fmt(R.valor-imposto)}</b></div>` : '')
    + (R.itens.length ? R.itens.slice(0,3).map(x=>
        `<div><span>${dd2(x.data)} · ${escapeHtml(x.descricao||'')}</span><b class="money ${x.delta>0?'pos':'neg'}">${x.delta>0?'+':'−'} ${fmt(Math.abs(x.delta))}</b></div>`).join('') : '')
    + `<p class="hint">~${R.taxaAnual.toLocaleString('pt-BR',{maximumFractionDigits:1})}% a.a. bruto (CDI ${R.cdiAnual.toLocaleString('pt-BR',{maximumFractionDigits:2})}%).`
    + (R.cofre.isento ? ' Isento de IR.' : ` Líquido estimado: IR${L.iof ? ' e IOF' : ''} sobre o que rendeu desde ${dd2(R.from)}.`)
    + (R.antes ? ` ${R.antes} lançamento(s) anteriores já estão no valor.` : '') + '</p>';
  reservaModal.showModal();
}
iList.addEventListener('click', e=>{ const b = e.target.closest('[data-cofre]'); if(b) showReservaModal(b.dataset.cofre); });
btnCloseReserva.addEventListener('click', ()=>reservaModal.close());
btnUpdateReserva.addEventListener('click', ()=>{
  reservaModal.close();
  goTab('plan');
  const inp = cofresList.querySelector(`input[data-cofre="${CSS.escape(cofreAberto)}"][data-f="valor"]`);
  if(inp){ inp.focus(); inp.select(); inp.scrollIntoView({behavior:'smooth',block:'center'}); }
});

// ---- Cofres (Planejar) ----
const papelOf = c => c.emergencia ? 'emergencia' : c.patrimonio ? 'patrimonio' : '';
// O valor do cofre é o de AGORA: mudar o valor (ou tocar em "Valor de agora") faz o app somar só o que for lançado depois.
const agoraCofre = () => ({data: todayISO(), em: Date.now()});
// "Somando desde 01/11 às 10:30": a partir de quando o app soma o que for lançado
function somandoDesde(data, em){
  if(!data) return 'Digite o valor de agora';
  return `Somando desde ${dd2(data)}${em ? ' às '+new Date(em).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}) : ''}`;
}
// Na lista de lançamentos, guardar e resgatar mostram em qual cofre (quando há mais de um)
function cofreDoTx(t){
  if(!CAT_COFRE.includes(t.categoria)) return '';
  const cofres = cofresOf(config);
  return cofres.length>1 ? ' → '+escapeHtml(cofreOf(t, cofres).nome) : '';
}
function renderCofresSettings(){
  const cofres = cofresOf(config);
  // Sem papel marcado, o que você guardar sem escolher o cofre cai no primeiro da lista: avisa
  const avisos = cofres.length<2 ? [] : [
    !cofres.some(c=>c.emergencia) && 'Nenhum cofre está como <b>Emergência</b>: "Reserva" sem cofre escolhido vai para o primeiro da lista.',
    !cofres.some(c=>c.patrimonio) && 'Nenhum cofre está como <b>Patrimônio</b>: "Investimentos" sem cofre escolhido vai para o primeiro que não é de emergência.',
  ].filter(Boolean);
  cofresList.innerHTML = avisos.map(a=>`<p class="note avisoCofre">${a}</p>`).join('') + cofres.map(c=>{
    const id = escapeHtml(c.id);
    const temMeta = c.emergencia || c.patrimonio;
    // 4 linhas por cofre: nome e papel · valor e % do CDI · meta e IR · desde quando soma
    return `<div class="group">`
      + `<div class="row vrSaldo"><input type="text" class="nomeSaldo" data-cofre="${id}" data-f="nome" value="${escapeHtml(c.nome)}" autocomplete="off" aria-label="Nome do cofre">`
        + `<select data-cofre="${id}" data-f="papel" aria-label="Para que serve">`
        + [['emergencia','Emergência'],['patrimonio','Patrimônio'],['','Outro']].map(([v,l])=>`<option value="${v}" ${papelOf(c)===v?'selected':''}>${l}</option>`).join('')
        + `</select></div>`
      + `<div class="row duo"><span>Valor</span><i class="unit">R$</i><input type="number" step="any" inputmode="decimal" data-cofre="${id}" data-f="valor" value="${c.valor||''}" aria-label="Valor de agora">`
        + `<input type="number" step="any" inputmode="decimal" data-cofre="${id}" data-f="cdi" value="${c.cdi||''}" aria-label="Rende quanto % do CDI"><i class="unit">% CDI</i></div>`
      + `<div class="row duo"><span>${temMeta ? 'Meta' : 'Imposto'}</span>`
        + (temMeta ? `<i class="unit">R$</i><input type="number" step="any" inputmode="decimal" data-cofre="${id}" data-f="meta" value="${(c.emergencia ? config.metaReserva : config.metaPatrim)||''}" aria-label="Meta">` : '')
        + `<select data-cofre="${id}" data-f="isento" aria-label="Imposto de renda"><option value="" ${c.isento?'':'selected'}>Com IR</option><option value="1" ${c.isento?'selected':''}>Isento</option></select></div>`
      + `<div class="row duo"><span>IOF (30 dias)</span><select data-cofre="${id}" data-f="iof" aria-label="Cobrança de IOF"><option value="0" ${c.iof===true?'':'selected'}>Sem IOF · Mercado Pago</option><option value="1" ${c.iof===true?'selected':''}>Com IOF</option></select></div>`
      + `<div class="row cofreDesde"><span>${somandoDesde(c.data, c.em)}</span><button type="button" class="linkBtn" data-agora="${id}">Valor de agora</button>`
      + (cofres.length>1 ? `<button type="button" class="linkBtn danger" data-delcofre="${id}" aria-label="Remover ${escapeHtml(c.nome)}">Remover</button>` : '')
      + '</div></div>';
  }).join('');
}
cofresList.addEventListener('change', e=>{
  const inp = e.target.closest('[data-cofre][data-f]'); if(!inp) return;
  const f = inp.dataset.f, id = inp.dataset.cofre;
  let cofres = cofresOf(config);
  if(f==='meta'){ // a meta é da reserva de emergência ou do patrimônio (quem tiver esse papel)
    const c = cofres.find(x=>x.id===id), v = parseFloat(inp.value)||0;
    config = {...config, ...(c && c.emergencia ? {metaReserva:v} : {metaPatrim:v})};
    saveLocalState(); render(); showToast('Meta salva ✓'); return;
  }
  if(f==='papel'){
    const papel = inp.value;
    cofres = cofres.map(c=>c.id===id ? {...c, emergencia: papel==='emergencia', patrimonio: papel==='patrimonio'}
      : {...c, emergencia: papel==='emergencia' ? false : c.emergencia, patrimonio: papel==='patrimonio' ? false : c.patrimonio});
    if(!cofres.some(c=>c.emergencia)){ const i = cofres.findIndex(c=>c.id!==id); if(i>=0) cofres[i] = {...cofres[i], emergencia:true, patrimonio:false}; }
  }else{
    let v = inp.value;
    if(f==='nome'){ v = v.trim(); if(!v){ renderCofresSettings(); return; } }
    else if(f==='isento' || f==='iof') v = v==='1';
    else v = parseFloat(v)||0;
    const extra = f==='valor' ? agoraCofre() : {};
    cofres = cofres.map(c=>c.id===id ? {...c, [f]:v, ...extra} : c);
  }
  config = {...config, cofres};
  saveLocalState(); renderCofresSettings(); render();
  if(f==='valor') showToast('Valor guardado ✓ · daqui pra frente soma o que você lançar');
});
cofresList.addEventListener('click', e=>{
  const ag = e.target.closest('button[data-agora]');
  if(ag){
    config = {...config, cofres: cofresOf(config).map(c=>c.id===ag.dataset.agora ? {...c, ...agoraCofre()} : c)};
    saveLocalState(); renderCofresSettings(); render();
    showToast('Pronto ✓ · o valor informado é o de agora; só o que você lançar depois soma'); return;
  }
  const b = e.target.closest('button[data-delcofre]'); if(!b) return;
  const c = cofresOf(config).find(x=>x.id===b.dataset.delcofre); if(!c) return;
  if(!window.confirm(`Remover o cofre "${c.nome}"? Os lançamentos dele passam para a reserva de emergência.`)) return;
  let cofres = cofresOf(config).filter(x=>x.id!==c.id);
  if(!cofres.some(x=>x.emergencia)) cofres = cofres.map((x,i)=>i===0 ? {...x, emergencia:true} : x);
  config = {...config, cofres};
  saveLocalState(); renderCofresSettings(); render();
});
btnAddCofre.addEventListener('click', ()=>{
  const cofres = cofresOf(config);
  const temPatrim = cofres.some(c=>c.patrimonio);
  const novo = {id:'cf_'+Math.random().toString(36).slice(2,8), nome: temPatrim ? `Cofre ${cofres.length+1}` : 'Patrimônio', valor:0, ...agoraCofre(), cdi:130, emergencia:false, patrimonio:!temPatrim};
  config = {...config, cofres:[...cofres, novo]};
  saveLocalState(); renderCofresSettings(); render();
  showToast('Cofre adicionado ✓ · dê um nome e informe o valor');
});

// ---- Configurações (aba Planejar) ----
// ---- Contas e cartões (Planejar) ----
function renderContasSettings(){
  const ents = entitiesOf(config);
  const linhaSaldo = (e, extra='') => `<div class="row vrSaldo"><input type="text" class="nomeSaldo" data-id="${escapeHtml(e.id)}" data-f="nome" value="${escapeHtml(e.nome)}" autocomplete="off" aria-label="Nome">`
    + `<i class="unit">R$</i><input type="number" step="any" inputmode="decimal" data-id="${escapeHtml(e.id)}" data-f="saldoInicial" value="${e.saldoInicial||''}" aria-label="Saldo de agora (${escapeHtml(e.nome)})">${extra}</div>`;
  const remover = e => `<button type="button" class="linkBtn danger" data-del="${escapeHtml(e.id)}" aria-label="Remover ${escapeHtml(entityLabel(e))}">Remover</button>`;
  const contas = ents.filter(e=>e.tipo==='conta'), cartoes = ents.filter(e=>e.tipo==='cartao');
  // Contas: nome e saldo de agora numa linha; embaixo, desde quando soma
  const htmlContas = contas.map(e=>`<div class="group">${linhaSaldo(e)}`
    + `<div class="row cofreDesde"><span>${somandoDesde(e.saldoData, e.saldoEm)}</span><button type="button" class="linkBtn" data-agoraconta="${escapeHtml(e.id)}">Valor de agora</button>${contas.length>1 ? remover(e) : ''}</div></div>`).join('');
  // Cartão em 2 linhas: nome e limite · dia do fechamento e do vencimento
  const htmlCartoes = cartoes.map(e=>{
    const id = escapeHtml(e.id);
    return `<div class="group">`
      + `<div class="row vrSaldo"><input type="text" class="nomeSaldo" data-id="${id}" data-f="nome" value="${escapeHtml(e.nome)}" autocomplete="off" aria-label="Nome do cartão">`
        + `<i class="unit">limite R$</i><input type="number" step="any" inputmode="decimal" data-id="${id}" data-f="limite" value="${e.limite||''}" aria-label="Limite"></div>`
      + `<div class="row duo"><span>Fecha · vence</span><i class="unit">dia</i><input type="number" min="1" max="31" inputmode="numeric" data-id="${id}" data-f="fecha" value="${e.fecha||''}" aria-label="Fatura fecha no dia">`
        + `<i class="unit">dia</i><input type="number" min="1" max="31" inputmode="numeric" data-id="${id}" data-f="vence" value="${e.vence||''}" aria-label="Fatura vence no dia"></div>`
      + (cartoes.length>1 ? `<div class="row cofreDesde"><span></span>${remover(e)}</div>` : '') + '</div>';
  }).join('');
  // Cartão benefício: um bloco por cartão (VR), com um saldo por linha e um só "Valor de agora" para todos
  const grupos = [...new Set(ents.filter(e=>e.tipo==='beneficio').map(e=>e.grupo||'VR'))];
  const htmlVr = grupos.map(g=>{
    const saldos = ents.filter(e=>e.tipo==='beneficio' && (e.grupo||'VR')===g);
    const ref = saldos.reduce((a,e)=>(e.saldoEm||0)>(a.saldoEm||0) ? e : a, saldos[0]);
    return `<h4 class="groupTitle">Benefício · ${escapeHtml(g)}</h4><div class="group">`
      + `<label class="row"><span>Cartão benefício</span><input type="text" data-id="${escapeHtml(saldos[0].id)}" data-f="grupo" value="${escapeHtml(g)}" autocomplete="off"></label>`
      + saldos.map(e=>linhaSaldo(e, `<button type="button" class="xBtn" data-del="${escapeHtml(e.id)}" aria-label="Remover ${escapeHtml(entityLabel(e))}">✕</button>`)).join('')
      + `<div class="row cofreDesde"><span>${somandoDesde(ref.saldoData, ref.saldoEm)}</span><button type="button" class="linkBtn" data-agoragrupo="${escapeHtml(g)}">Valor de agora</button></div></div>`;
  }).join('');
  // Carteira: o dinheiro em espécie que você tem na mão (lançamentos com forma Dinheiro)
  const htmlCarteira = ents.filter(e=>e.tipo==='dinheiro').map(e=>`<h4 class="groupTitle">Dinheiro em espécie</h4><div class="group">${linhaSaldo(e)}`
    + `<div class="row cofreDesde"><span>${somandoDesde(e.saldoData, e.saldoEm)}</span><button type="button" class="linkBtn" data-agoraconta="${escapeHtml(e.id)}">Valor de agora</button></div></div>`).join('');
  contasList.innerHTML = `<h4 class="groupTitle">Conta${contas.length>1?'s':''}</h4>${htmlContas}<h4 class="groupTitle">Cartão de crédito</h4>${htmlCartoes}${htmlVr}${htmlCarteira}`;
  btnAddBeneficio.textContent = ents.some(e=>e.tipo==='beneficio') ? '+ Saldo VR' : '+ VR';
}
contasList.addEventListener('change', e=>{
  const inp = e.target.closest('input[data-f]'); if(!inp) return;
  const f = inp.dataset.f; let v = inp.value;
  if(f==='nome' || f==='grupo'){ v = v.trim(); if(!v){ renderContasSettings(); return; } }
  else if(f==='fecha' || f==='vence'){ v = Math.min(Math.max(Math.round(parseFloat(v)||0),0),31); }
  else v = parseFloat(v)||0;
  // O saldo digitado é o de AGORA: daqui pra frente soma só o que for lançado depois (como nos cofres).
  const extra = f==='saldoInicial' ? {saldoData: todayISO(), saldoEm: Date.now()} : {};
  const alvo = entitiesOf(config).find(x=>x.id===inp.dataset.id);
  const mesmoGrupo = x => f==='grupo' && alvo && x.tipo==='beneficio' && (x.grupo||'VR')===(alvo.grupo||'VR');
  config = {...config, contas: entitiesOf(config).map(x=>x.id===inp.dataset.id || mesmoGrupo(x) ? {...x, [f]:v, ...extra} : x)};
  saveLocalState(); render();
  if(f==='grupo' || f==='saldoInicial') renderContasSettings();
  if(f==='saldoInicial') showToast('Saldo guardado ✓ · daqui pra frente soma o que você lançar');
});
contasList.addEventListener('click', e=>{
  const gr = e.target.closest('button[data-agoragrupo]');
  if(gr){ // todos os saldos do cartão benefício passam a somar a partir de agora
    const agora = {saldoData: todayISO(), saldoEm: Date.now()};
    config = {...config, contas: entitiesOf(config).map(x=>x.tipo==='beneficio' && (x.grupo||'VR')===gr.dataset.agoragrupo ? {...x, ...agora} : x)};
    saveLocalState(); renderContasSettings(); render();
    showToast('Pronto ✓ · os saldos informados são os de agora'); return;
  }
  const ag = e.target.closest('button[data-agoraconta]');
  if(ag){
    config = {...config, contas: entitiesOf(config).map(x=>x.id===ag.dataset.agoraconta ? {...x, saldoData: todayISO(), saldoEm: Date.now()} : x)};
    saveLocalState(); renderContasSettings(); render();
    showToast('Pronto ✓ · o saldo informado é o de agora; só o que você lançar depois conta'); return;
  }
  const b = e.target.closest('button[data-del]'); if(!b) return;
  const ent = entitiesOf(config).find(x=>x.id===b.dataset.del); if(!ent) return;
  const destino = ent.tipo==='cartao' ? 'o primeiro cartão da lista' : ent.tipo==='conta' ? 'a primeira conta da lista' : 'o primeiro saldo do benefício (ou a conta, se não sobrar nenhum)';
  if(!window.confirm(`Remover "${entityLabel(ent)}"? Os lançamentos dele passam para ${destino}.`)) return;
  config = {...config, contas: entitiesOf(config).filter(x=>x.id!==ent.id)};
  saveLocalState(); renderContasSettings(); render();
});
function addEntity(tipo){
  const ents = entitiesOf(config);
  const id = 'c_' + Math.random().toString(36).slice(2,8);
  const n = ents.filter(x=>x.tipo===tipo).length + 1;
  const nova = tipo==='conta' ? {id, nome:`Conta ${n}`, tipo, saldoInicial:0, saldoData:''} : {id, nome:`Cartão ${n}`, tipo, limite:0, fecha:0, vence:0};
  config = {...config, contas:[...ents, nova]};
  saveLocalState(); renderContasSettings(); render();
}
btnAddConta.addEventListener('click', ()=>addEntity('conta'));
btnAddCartao.addEventListener('click', ()=>addEntity('cartao'));
// Cartão benefício: na primeira vez cria o VR com 3 saldos separados (nomes editáveis); depois, um saldo a mais.
btnAddBeneficio.addEventListener('click', ()=>{
  const ents = entitiesOf(config), vrs = ents.filter(e=>e.tipo==='beneficio');
  const novo = nome => ({id:'b_'+Math.random().toString(36).slice(2,8), nome, tipo:'beneficio', grupo: vrs[0]?.grupo || 'VR', saldoInicial:0, saldoData:''});
  const novos = vrs.length ? [novo(`Saldo ${vrs.length+1}`)] : ['Refeição','Alimentação','Mobilidade'].map(novo);
  config = {...config, contas:[...ents, ...novos]};
  saveLocalState(); renderContasSettings(); render();
  showToast(vrs.length ? 'Saldo adicionado ✓' : 'VR criado com 3 saldos ✓ · ajuste os nomes e informe cada saldo');
});

function fillCfgForm(){
  cfgSalario.value=config.salario; cfgDias.value=config.dias; cfgVr.value=config.vr; cfgVt.value=config.vt;
  cfgFaculdade.value=config.faculdade; cfgCelular.value=config.celular; cfgParcelasRestantes.value=celularRestantes();
  cfgCartao.value=config.cartao; cfgInvestAlvo.value=config.investAlvo;
  cfgCdiAnual.value=config.cdiAnual||'';
  renderContasSettings(); renderCofresSettings();
}
// Renda e gastos do mês: salvam sozinhos ao sair do campo (como contas e cofres), sem botão "Salvar".
function saveCfgForm(){
  const n = el => parseFloat(el.value)||0;
  config = {
    ...config, salario:n(cfgSalario), dias:n(cfgDias), vr:n(cfgVr), vt:n(cfgVt), faculdade:n(cfgFaculdade), celular:n(cfgCelular),
    // mudou as parcelas restantes: passa a contar deste mês
    ...(n(cfgParcelasRestantes)!==celularRestantes() ? {parcelasRestantes:n(cfgParcelasRestantes), parcelasDesde:curMonth()} : {}),
    cartao:n(cfgCartao), investAlvo:n(cfgInvestAlvo), cdiAnual:n(cfgCdiAnual)||13.65
  };
  saveLocalState(); render();
  showToast('Salvo ✓');
}
[...cfgGroup.querySelectorAll('input'), cfgCdiAnual].forEach(inp=>inp.addEventListener('change', saveCfgForm));

// ---- Início ----
function setRing(ringEl, textEl, ratio){
  const p = Math.min(Math.max(ratio,0),1);
  ringEl.setAttribute('stroke-dasharray', `${(p*100).toFixed(2)} 100`);
  ringEl.classList.toggle('done', ratio>=1);
  textEl.textContent = pct(p);
}

function renderGeral(){
  const monthList = transactions.filter(t=>(t.data||'').startsWith(selectedMonth));
  const S = monthSummary(transactions, selectedMonth);
  const hoje = todayISO();
  const dd = iso => iso ? iso.slice(8,10)+'/'+iso.slice(5,7) : '';

  // 1) Contas: cada uma com o seu saldo (nunca somados)
  const accs = accountsOverview(transactions, config, hoje);
  const a0 = accs[0];
  cLabel.textContent = accs.length>1 ? `Conta · ${a0.entity.nome}` : 'Conta';
  cSaldo.textContent = a0.configurado ? fmt(a0.saldo) : '—';
  cPill.textContent = a0.configurado ? '' : 'Informe o saldo atual em Planejar → Contas e cartões';
  const vrs = benefitsOverview(transactions, config, hoje);
  const temVr = vrs.length>0;
  // O que de fato entrou e saiu da conta no mês (inclui fatura paga, dinheiro guardado e transferências),
  // para bater com a variação do saldo. Gasto de verdade fica no Resultado do mês.
  const entsAll = entitiesOf(config);
  const movConta = monthList.filter(t=>t.pago!=='Não' && kindOf(t, entsAll)==='conta');
  cEntradas.textContent = fmt(sum(movConta, t=>t.tipo==='Entrada' ? (Number(t.valor)||0) : 0));
  cSaidas.textContent = fmt(sum(movConta, t=>t.tipo==='Saída' ? (Number(t.valor)||0) : 0));
  // Carteira (dinheiro em espécie): saldo à parte, só aparece se você usa dinheiro ou informou um valor
  const usaDinheiro = transactions.some(t=>t.forma==='Dinheiro');
  const carteiras = accountsOverview(transactions, config, hoje, 'dinheiro').filter(c=>usaDinheiro || Number(c.entity.saldoInicial));
  cList.innerHTML = accs.slice(1).map(a=>`<div class="kRow"><span>${escapeHtml(a.entity.nome)}</span><b class="money">${a.configurado ? fmt(a.saldo) : '—'}</b></div>`).join('')
    + carteiras.map(c=>`<div class="kRow"><span>${escapeHtml(c.entity.nome)} · dinheiro</span><b class="money">${fmt(c.saldo)}</b></div>`).join('');
  cNote.textContent = '';

  // 2) Cartões: fatura aberta, faturas fechadas a pagar e limite
  const cards = cardsOverview(transactions, config, hoje);
  const card = cards[0];
  const varios = cards.length>1;
  kLabel.textContent = varios ? `Fatura atual · ${card.entity.nome}` : 'Fatura atual';
  kAberta.textContent = fmt(card.aberta.faltam);
  // fechamento e vencimento na linha do título: um bloco a menos dentro do cartão
  kSub.textContent = card.configurado ? `ciclo aberto · fecha ${dd(card.aberta.end)}${card.aberta.due ? ' · vence '+dd(card.aberta.due) : ''}` : 'compras do mês';
  kPill.textContent = card.configurado ? '' : 'Informe fechamento e vencimento em Planejar';
  kBarWrap.hidden = !(card.limite>0);
  if(card.limite>0){ const r = card.usado/card.limite; kBar.style.width = Math.min(Math.max(r,0),1)*100+'%'; kBar.className = r>=1 ? 'over' : r>=.8 ? 'warn' : ''; }
  const pend = cards.flatMap(c=>c.pendentes.map(i=>({c,i})));
  // Próximas faturas (ex.: Pix cobrado só em fevereiro): aparecem aqui pra não parecer que sumiram,
  // mas separadas do bloco "a pagar" — ainda não fecharam, sem botão de pagar e fora do total a pagar.
  const prox = cards.flatMap(c=>(c.proximas||[]).map(i=>({c,i})));
  kFechadaLabel.textContent = pend.length ? `A pagar (${pend.length} fatura${pend.length===1?'':'s'})` : 'Faturas fechadas';
  kFechada.textContent = pend.length ? fmt(sum(pend, p=>p.i.faltam)) : 'nada a pagar';
  kList.innerHTML = pend.map(({c,i})=>
    `<div class="kRow"><span>${varios ? escapeHtml(c.entity.nome)+' · ' : ''}A pagar · ${i.due ? 'vence '+dd(i.due) : 'fatura de '+i.key.slice(5,7)+'/'+i.key.slice(0,4)}${i.status==='vencida'?' · vencida':''}${i.pago>0?' · pago '+fmt(i.pago):''}</span><b class="money">${fmt(i.faltam)}</b><button type="button" data-paga="${escapeHtml(c.entity.id+'|'+i.key)}">Já paguei</button></div>`).join('')
    + (prox.length ? `<div class="heroNote">Próximas faturas — ainda não entram no a pagar</div>` : '')
    + prox.map(({c,i})=>
    `<div class="kRow"><span>${varios ? escapeHtml(c.entity.nome)+' · ' : ''}Próxima fatura · ${monthLabel(i.key)}${i.due ? ' · vence '+dd(i.due) : ''}</span><b class="money">${fmt(i.faltam)}</b></div>`).join('')
    + cards.slice(1).map(c=>`<div class="kRow"><span>${escapeHtml(c.entity.nome)} · aberta${c.aberta.due ? ' · vence '+dd(c.aberta.due) : ''}${c.limite>0 ? ' · livre '+fmt(Math.max(c.livre,0)) : ''}</span><b class="money">${fmt(c.aberta.faltam)}</b></div>`).join('');
  kLivre.textContent = card.limite>0 ? fmt(Math.max(card.livre,0)) : '—';
  kNote.textContent = '';

  // 3) Cartão benefício (VR): cada saldo separado
  vrCard.hidden = !temVr;
  if(temVr){
    bLabel.textContent = vrs.length===1 ? vrs[0].grupo : 'Benefícios';
    bSub.textContent = S.noBeneficio>0 ? `gasto no mês ${fmt(S.noBeneficio)}` : '';
    bList.innerHTML = vrs.map(g=>g.saldos.map(w=>
      `<div><small>${vrs.length>1 ? escapeHtml(g.grupo)+' · ' : ''}${escapeHtml(w.entity.nome)}</small><b class="money">${w.configurado ? fmt(w.saldo) : '—'}</b></div>`).join('')).join('');
  }

  // 4) Investimentos: cada cofre separado; a reserva de emergência mostra a meta
  const cofres = cofresAgora();
  const rendeu = sum(cofres, c=>c.rendimento);
  iSub.textContent = rendeu>=0.01 ? `rendeu ${fmt(rendeu)}` : '';
  iList.innerHTML = cofres.map(c=>{
    const alvo = c.cofre.emergencia ? config.metaReserva : c.cofre.patrimonio ? config.metaPatrim : 0;
    const meta = alvo>0 ? Math.min(c.valor/alvo,1) : null;
    return `<button type="button" data-cofre="${escapeHtml(c.cofre.id)}"><small>${escapeHtml(c.cofre.nome)}</small><b class="money">${fmt(c.valor)}</b>`
      + (meta!==null ? `<i class="miniBar"><i style="width:${(meta*100).toFixed(1)}%"></i></i><small>${pct(meta)} da meta</small>` : '') + '</button>';
  }).join('');

  // 5) Resultado do mês: tudo que foi gasto, na conta, no cartão ou no VR
  heroMonth.textContent = selectedMonth.slice(0,4)===curMonth().slice(0,4) ? monthLabel(selectedMonth).replace(/ de \d{4}$/,'') : monthLabel(selectedMonth);
  const ajuste = ajusteSobrouDo(selectedMonth);
  hSaldo.textContent = fmt(S.resultado + ajuste);
  hEntradas.textContent = fmt(S.entradas); hSaidas.textContent = fmt(S.pagas);
  hSaidas.title = `Débito, Pix e dinheiro ${fmt(S.saidas - S.noCartao)} + fatura paga ${fmt(S.faturasPagas)}`;
  // fatura paga já conta no Sobrou: fica fora da linha do que "não conta"
  const neutros = neutralSummary(transactions, selectedMonth).filter(n=>n.categoria!=='Fatura paga' && !(S.resgatado>0 && n.categoria==='Resgate'));
  neutrosNote.hidden = !neutros.length;
  // uma linha só: o total do que não conta (fatura paga, cofres, transferências); o detalhe fica em "Ver"
  neutrosNote.innerHTML = neutros.length ? `Não contam como gasto nem ganho: <span class="money">${fmt(sum(neutros, n=>n.total))}</span> <button type="button" id="btnVerNeutros">Ver</button>` : '';
  neutrosNote.title = neutros.map(n=>`${n.categoria}: ${fmt(n.total)} (${n.n})`).join(' · ');
  const recebido = S.entradas + S.resgatado;
  heroPill.textContent = recebido>0
    ? (S.pagas>recebido ? 'saiu mais do que entrou' : `${pct(S.pagas/recebido)} saiu`)
    : (S.pagas>0 ? 'Sem entradas neste mês' : '');
  // resgate dos cofres que pagou contas e compras no crédito ainda não pagas: uma linha cada
  const notas = [];
  if(S.resgatado>0) notas.push(`Tirou dos cofres: <span class="money">${fmt(S.resgatado)}</span> · conta no Sobrou`);
  if(S.noCartao>0) notas.push(`No crédito este mês: <span class="money">${fmt(S.noCartao)}</span> · entra no Sobrou quando você pagar a fatura`);
  if(ajuste) notas.push(`Ajuste do mês: <span class="money">${fmt(ajuste)}</span> · <button type="button" id="btnTirarAjuste">tirar</button>`);
  creditoNote.hidden = !notas.length;
  creditoNote.innerHTML = notas.join('<br>');

  // Plano: só o salário é dinheiro livre; VR e VT ficam no cartão benefício. O celular quitado sai dos fixos.
  const recursos = config.salario;
  const beneficios = (config.vr + config.vt)*config.dias;
  const despesas = config.faculdade + (celularRestantes()>0 ? config.celular : 0) + config.cartao + config.investAlvo;
  vRecursos.textContent = fmt(recursos);
  vDespesas.textContent = fmt(despesas);
  vSaldoPlan.textContent = fmt(recursos-despesas);
  planPill.textContent = recursos>0 ? `${pct(despesas/recursos)} do salário` : '';
  vBenef.hidden = !(beneficios>0);
  vBenef.textContent = `+ VR e VT ${fmt(beneficios)} no cartão benefício (não entram na sobra).`;


  renderCategories();
  renderInsights();
  renderParcelas();
  renderRecent(monthList);
  welcomeCard.hidden = transactions.length>0;
}

function renderCategories(){
  const rows = categoryTotals(transactions, selectedMonth);
  if(!rows.length){
    catStack.innerHTML = '';
    catList.innerHTML = `<div class="empty">Nenhuma saída em ${escapeHtml(monthLabel(selectedMonth))}.</div>`;
    return;
  }
  const total = sum(rows, r=>r.total);
  catStack.innerHTML = rows.map(r=>`<i style="flex:${r.total};--c:${catMeta(r.categoria).color}"></i>`).join('');
  catList.innerHTML = rows.slice(0,4).map(r=>{
    const m = catMeta(r.categoria);
    return `<button type="button" class="catRow" data-category="${escapeHtml(r.categoria)}" style="--c:${m.color}">`
      + `<span class="catIcon" aria-hidden="true">${m.emoji}</span>`
      + `<span class="catName">${escapeHtml(r.categoria)}<small>${pct(r.total/total)}</small></span>`
      + `<span class="catAmt money">${fmt(r.total)}</span></button>`;
  }).join('');
}
catList.addEventListener('click', e=>{
  const row = e.target.closest('.catRow'); if(!row) return;
  fMes.value = selectedMonth; fCategoria.value = row.dataset.category; fBusca.value = '';
  setTipoFilter('Saída'); goTab('lanc');
});

function txItem(t){
  const m = catMeta(t.categoria);
  const entrada = t.tipo==='Entrada';
  const neutro = isNeutral(t), inst = parseInstallment(t.descricao);
  return `<button type="button" class="tx${neutro?' neutral':''}" data-id="${escapeHtml(t.id)}" style="--c:${m.color}">`
    + `<span class="txIcon" aria-hidden="true">${m.emoji}</span>`
    + `<span class="txBody"><span class="txDesc">${escapeHtml(t.descricao||'')}</span>`
    + `<span class="txMeta">${escapeHtml(t.categoria||'—')}${cofreDoTx(t)}${t.forma ? ' · '+escapeHtml(t.forma) : ''}${t.pago==='Não' ? '<em class="badge">Não pago</em>' : ''}${inst ? `<em class="badge parc">${inst.n}/${inst.total}</em>` : ''}${neutro ? '<em class="badge neutro">não conta</em>' : ''}</span></span>`
    + `<span class="txVal money ${entrada&&!neutro?'pos':''}">${neutro?'↔':entrada?'+':'−'} ${fmt(Math.abs(Number(t.valor)||0))}</span></button>`;
}
function sortRecentFirst(list){
  return list.map((t,i)=>[t,i]).sort((a,b)=> (b[0].data||'').localeCompare(a[0].data||'') || b[1]-a[1]).map(x=>x[0]);
}
function renderRecent(monthList){
  const items = sortRecentFirst(monthList).slice(0,4);
  recentList.innerHTML = items.length
    ? `<div class="txGroup">${items.map(txItem).join('')}</div>`
    : `<div class="empty">Nenhum lançamento em ${escapeHtml(monthLabel(selectedMonth))}.</div>`;
}
[recentList, list].forEach(container=>container.addEventListener('click', e=>{
  const row = e.target.closest('.tx'); if(row) startEdit(row.dataset.id);
}));

// ---- Evolução dos últimos 6 meses ----
function renderEvolution(){
  const rows = monthlyTotals(transactions, selectedMonth, 6);
  if(rows.every(d=>!d.entradas && !d.saidas)){
    evoChart.innerHTML = '<div class="empty">Sem lançamentos nos últimos 6 meses.</div>'; return;
  }
  const W = 300, H = 130, top = 8, plotH = H - top - 22, slot = W / rows.length, bw = slot * 0.3;
  const max = Math.max(1, ...rows.flatMap(d=>[d.entradas, d.saidas]));
  const bars = rows.map((d,i)=>{
    const x0 = i*slot + slot/2, he = d.entradas/max*plotH, hs = d.saidas/max*plotH;
    return `<g class="${d.month===selectedMonth?'evoCur':''}"><title>${escapeHtml(monthLabel(d.month))}: entradas ${fmt(d.entradas)}, saídas ${fmt(d.saidas)}</title>`
      + `<rect class="evoIn" x="${x0-bw-1}" y="${top+plotH-he}" width="${bw}" height="${Math.max(he,he>0?2:0)}" rx="3"/>`
      + `<rect class="evoOut" x="${x0+1}" y="${top+plotH-hs}" width="${bw}" height="${Math.max(hs,hs>0?2:0)}" rx="3"/>`
      + `<text x="${x0}" y="${H-6}" text-anchor="middle">${escapeHtml(monthShort(d.month))}</text></g>`;
  }).join('');
  evoChart.innerHTML = `<svg class="evoSvg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Entradas e saídas dos últimos 6 meses">`
    + `<line class="evoBase" x1="0" x2="${W}" y1="${top+plotH}" y2="${top+plotH}"/>${bars}</svg>`
    + '<div class="evoLegend"><span><i class="evoIn"></i>Entradas</span><span><i class="evoOut"></i>Saídas</span></div>';
}

// ---- Lançamentos: filtros e lista ----
function populateFilters(){
  const months = [...new Set([...transactions.map(t=>(t.data||'').slice(0,7)).filter(Boolean),selectedMonth])].sort().reverse();
  const curMes = fMes.value;
  fMes.innerHTML = '<option value="">Todos os meses</option>' + months.map(m=>`<option value="${escapeHtml(m)}">${escapeHtml(cap(monthShort(m))+' '+m.slice(0,4))}</option>`).join('');
  if(months.includes(curMes)) fMes.value = curMes;
  const ents = entitiesOf(config), curConta = fConta.value;
  fConta.hidden = ents.length<=2;
  fConta.innerHTML = '<option value="">Todas as contas</option>' + ents.map(e=>`<option value="${escapeHtml(e.id)}">${escapeHtml(entityLabel(e))}</option>`).join('');
  const temVr = ents.some(e=>e.tipo==='beneficio');
  chipVr.hidden = !temVr;
  if(!temVr && viewFilter==='beneficio'){ viewFilter = ''; viewChips.querySelectorAll('button').forEach(x=>x.classList.toggle('on', x.dataset.v==='')); }
  if(ents.some(e=>e.id===curConta)) fConta.value = curConta;
  const cats = [...new Set(transactions.map(t=>t.categoria).filter(Boolean))].sort();
  const curCat = fCategoria.value;
  fCategoria.innerHTML = '<option value="">Todas categorias</option>' + cats.map(c=>`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  if(cats.includes(curCat)) fCategoria.value = curCat;
}
function filteredList(){
  const ents = entitiesOf(config);
  return transactions.filter(t=>
    (!fMes.value || (t.data||'').startsWith(fMes.value)) &&
    (!fCategoria.value || t.categoria===fCategoria.value) &&
    (!tipoFilter || t.tipo===tipoFilter) &&
    (!fConta.value || belongsTo(t, entitiesOf(config).find(e=>e.id===fConta.value) || {tipo:'conta',id:''}, entitiesOf(config))) &&
    (!viewFilter || (viewFilter==='neutros' ? isNeutral(t) : kindOf(t, ents)===viewFilter)) &&
    matchesSearch(t, fBusca.value)
  );
}
// Ajustar o Sobrou: você informa o valor certo e o app guarda só a diferença do mês.
// Os lançamentos seguintes continuam somando e subtraindo normalmente a partir dele.
// "sobrouAjustes" é a regra nova (guardar não mexe no Sobrou); "ajusteSobrou" (v41) é convertido uma vez só.
function ajustesSobrou(){
  if(!config.sobrouAjustes && config.ajusteSobrou && Object.keys(config.ajusteSobrou).length){
    config = {...config, sobrouAjustes: FinLib.migrarAjusteSobrou(transactions, config.ajusteSobrou, configStamps.ajusteSobrou)};
    saveLocalState();
  }
  return config.sobrouAjustes || {};
}
function ajusteSobrouDo(mes){ return Number(ajustesSobrou()[mes])||0; }
function setAjusteSobrou(mes, delta){
  const m = {...ajustesSobrou()};
  if(Math.abs(delta)<0.005) delete m[mes]; else m[mes] = Math.round(delta*100)/100;
  config = {...config, sobrouAjustes: m};
  saveLocalState(); render();
}
btnAjusteSobrou.addEventListener('click', ()=>{
  const atual = monthSummary(transactions, selectedMonth).resultado + ajusteSobrouDo(selectedMonth);
  ajusteSobrouValor.value = (Math.round(atual*100)/100).toFixed(2);
  ajusteSobrouForm.hidden = false; ajusteSobrouValor.focus(); ajusteSobrouValor.select();
});
btnAjusteCancelar.addEventListener('click', ()=>{ ajusteSobrouForm.hidden = true; });
ajusteSobrouForm.addEventListener('submit', e=>{
  e.preventDefault();
  const valor = Number(String(ajusteSobrouValor.value).replace(',', '.'));
  if(!Number.isFinite(valor)) return;
  setAjusteSobrou(selectedMonth, valor - monthSummary(transactions, selectedMonth).resultado);
  ajusteSobrouForm.hidden = true;
  showToast('Sobrou ajustado ✓');
});
document.addEventListener('click', e=>{
  if(!e.target.closest('#btnTirarAjuste')) return;
  setAjusteSobrou(selectedMonth, 0);
  showToast('Ajuste removido');
});
document.addEventListener('click', e=>{
  if(!e.target.closest('#btnVerNeutros')) return;
  viewFilter = 'neutros'; fMes.value = selectedMonth; goTab('lanc');
  viewChips.querySelectorAll('button').forEach(x=>x.classList.toggle('on', x.dataset.v==='neutros'));
  render();
});
viewChips.querySelectorAll('button').forEach(b=>b.addEventListener('click', ()=>{
  viewFilter = b.dataset.v;
  viewChips.querySelectorAll('button').forEach(x=>x.classList.toggle('on', x===b));
  render();
}));
function setTipoFilter(value){
  tipoFilter = value;
  tipoChips.querySelectorAll('button').forEach(b=>b.classList.toggle('on', b.dataset.tipo===value));
}
tipoChips.querySelectorAll('button').forEach(b=>b.addEventListener('click', ()=>{ setTipoFilter(b.dataset.tipo); render(); }));
[fMes,fCategoria,fConta].forEach(el=>el.addEventListener('change', render));
fBusca.addEventListener('input', render);
quickClearFilters.addEventListener('click', ()=>{
  fMes.value = selectedMonth; fCategoria.value = ''; fConta.value = ''; fBusca.value = ''; setTipoFilter(''); render();
});

function renderLancamentos(){
  const filtered = filteredList();
  let entradas = 0, saidas = 0, naoPago = 0;
  for(const t of filtered){
    const v = Number(t.valor)||0;
    // Na visão Conta, pagamento de fatura e transferência próprias contam (mexem na conta); nas outras, ficam de fora.
    if(viewFilter==='conta' || viewFilter==='neutros' || !isNeutral(t)){ if(t.tipo==='Entrada') entradas += v; else saidas += v; }
    if(t.pago==='Não') naoPago++;
  }
  const rotulos = viewFilter==='neutros' ? ['Saldo destes itens','Entrou','Saiu'] : viewFilter==='cartao' ? ['Fatura (compras − estornos)','Estornos','Compras'] : viewFilter==='conta' ? ['Movimento da conta','Entrou','Saiu'] : viewFilter==='beneficio' ? ['Movimento do VR','Recebido','Gasto'] : ['Resultado','Entradas','Saídas'];
  lbSaldo.textContent = rotulos[0]; lbEntradas.textContent = rotulos[1]; lbSaidas.textContent = rotulos[2];
  vSaldo.textContent = fmt(viewFilter==='cartao' ? saidas-entradas : entradas-saidas);
  vEntradas.textContent = fmt(entradas); vSaidas.textContent = fmt(saidas);
  viewNote.hidden = !viewFilter;
  viewNote.textContent = viewFilter==='neutros' ? 'Pagamento de fatura, transferência entre contas suas, dinheiro guardado nos cofres e resgate: não entram em gastos nem ganhos. Se algum não deveria estar aqui, toque nele e troque a categoria.' : viewFilter==='cartao' ? 'Só compras no crédito. O pagamento da fatura aparece na visão Conta.'
    : viewFilter==='conta' ? 'Só o que entrou e saiu da conta (débito, Pix…). Dinheiro em espécie fica na carteira. Compras no crédito aparecem na visão Cartão.'
    : viewFilter==='beneficio' ? 'Só o que foi pago ou recebido no cartão benefício (forma "Benefício").' : '';
  pendMsg.hidden = naoPago===0;
  if(naoPago>0) pendMsg.innerHTML = `<b>${naoPago}</b> lançamento${naoPago===1?'':'s'} marcado${naoPago===1?'':'s'} como "Não pago"`;

  const today = todayISO();
  const days = groupByDay(sortRecentFirst(filtered));
  list.innerHTML = days.map(day=>
    `<section class="dayGroup"><header class="dayHead"><span>${escapeHtml(dayLabel(day.date, today))}</span><span class="money">${fmt(day.net)}</span></header>`
    + `<div class="txGroup">${day.items.map(txItem).join('')}</div></section>`
  ).join('');
  emptyMsg.hidden = filtered.length>0;
  quickClearFilters.hidden = !(fCategoria.value || fConta.value || tipoFilter || fBusca.value || fMes.value!==selectedMonth);
}

// ---- Planejar: orçamento restante ----
const FIXED_TARGETS = ['Faculdade','Celular','Cartão','Investimentos'];
const TARGET_LABEL = {'Cartão':'No crédito', 'Investimentos':'Guardado'}; // a chave continua "Cartão" (config.cartao) para não perder o valor salvo
const META_CATS = ['Moradia','Alimentação','Transporte','Saúde','Compras','Lazer','Taxas e impostos','Transferências','Outros'];
function renderBudgetChart(){
  const targets = {Faculdade:config.faculdade, Celular:config.celular, Cartão:config.cartao, Investimentos:config.investAlvo, ...(config.metas||{})};
  const spent = {};
  const monthOut = transactions.filter(t=>t.tipo==='Saída'&&!isNeutral(t)&&t.forma!=='Benefício'&&(t.data||'').startsWith(selectedMonth)); // gasto no VR não come as metas
  monthOut.forEach(t=>{ const c = t.categoria||'Outros'; spent[c] = (spent[c]||0) + (Number(t.valor)||0); });
  spent['Cartão'] = sum(monthOut, t=>t.forma==='Crédito' ? (Number(t.valor)||0) : 0); // o teto do cartão vale para tudo que foi no crédito
  // Meta de investimento: tudo que foi para QUALQUER cofre no mês (Reserva ou Investimentos), menos os resgates.
  // Dinheiro guardado não é gasto, então não entra nas outras metas.
  const G = guardadoNoMes(transactions, selectedMonth);
  spent['Investimentos'] = Math.max(G.liquido, 0);
  const detalhe = {Investimentos: G.resgates>0 ? `guardou ${fmt(G.aportes)} · resgatou ${fmt(G.resgates)}` : ''};
  const rows = Object.entries(targets).map(([category,target])=>{
    const used = spent[category]||0;
    const ratio = target>0 ? used/target : 0;
    const remaining = target-used;
    // guardar é o contrário de gastar: passar da meta é bom (verde), faltar é o aviso
    if(category==='Investimentos'){
      const ok = target>0 && used>=target;
      const fill = ok ? 'achieved' : '';
      const txt = target<=0 ? '' : ok ? (used>target ? `meta batida (+${fmt(used-target)})` : 'meta batida') : `faltam ${fmt(target-used)}`;
      return `<div class="budgetRow"><div class="budgetHead"><span>${escapeHtml(TARGET_LABEL[category])}<em class="money">${fmt(used)} de ${fmt(target)}</em></span>`
        + `<small class="money ${ok?'':'near'}">${txt}</small></div>`
        + (detalhe[category] ? `<small class="budgetSub money">${detalhe[category]}</small>` : '')
        + `<div class="bar"><div class="${fill}" style="width:${Math.min(ratio,1)*100}%"></div></div></div>`;
    }
    const over = remaining<0, done = !over && target>0 && remaining===0, near = !over && !done && ratio>=0.9;
    const state = over ? 'over' : near ? 'near' : '';
    const fillCls = over ? 'overfill' : near ? 'warnfill' : done ? 'achieved' : '';
    const text = over ? `passou ${fmt(Math.abs(remaining))}` : done ? 'no limite' : `restam ${fmt(remaining)}`;
    return `<div class="budgetRow"><div class="budgetHead"><span>${escapeHtml(TARGET_LABEL[category]||category)}<em class="money">${fmt(used)} de ${fmt(target)}</em></span>`
      + `<small class="money ${state}">${text}</small></div>`
      + (detalhe[category] ? `<small class="budgetSub money">${detalhe[category]}</small>` : '')
      + `<div class="bar"><div class="${fillCls}" style="width:${Math.min(ratio,1)*100}%"></div></div></div>`;
  }).join('');
  const semMeta = Object.entries(spent).filter(([c,v])=>v>0 && !(c in targets)).sort((a,b)=>b[1]-a[1]);
  budgetChart.innerHTML = rows + (semMeta.length
    ? `<div class="budgetExtra">Sem meta: ${semMeta.slice(0,3).map(([c,v])=>`${escapeHtml(c)} <span class="money">${fmt(v)}</span>`).join(' · ')}${semMeta.length>3 ? ` e mais ${semMeta.length-3}` : ''}.</div>` : '');
}

// ---- Metas por categoria ----
function renderMetas(){
  const metas = config.metas || {};
  metasList.innerHTML = Object.entries(metas).map(([c,v])=>
    `<div class="metaRow"><span>${escapeHtml(c)}</span><b class="money">${fmt(v)}</b><button type="button" data-meta="${escapeHtml(c)}" aria-label="Remover meta de ${escapeHtml(c)}">✕</button></div>`).join('');
  const used = new Set([...FIXED_TARGETS, ...Object.keys(metas)]);
  const extra = [...new Set(transactions.filter(t=>t.tipo==='Saída'&&!isNeutral(t)).map(t=>t.categoria).filter(Boolean))];
  const options = [...new Set([...META_CATS, ...extra])].filter(c=>!used.has(c));
  const cur = metaCat.value;
  metaCat.innerHTML = options.map(c=>`<option>${escapeHtml(c)}</option>`).join('');
  if(options.includes(cur)) metaCat.value = cur;
  btnAddMeta.disabled = !options.length;
}
btnAddMeta.addEventListener('click', ()=>{
  const v = parseFloat(metaValor.value);
  if(!metaCat.value || !(v>0)){ showToast('Escolha a categoria e o valor da meta'); return; }
  config = {...config, metas:{...(config.metas||{}), [metaCat.value]:v}};
  metaValor.value = ''; saveLocalState(); render(); showToast('Meta adicionada ✓');
});
metasList.addEventListener('click', e=>{
  const b = e.target.closest('button[data-meta]'); if(!b) return;
  const metas = {...(config.metas||{})}; delete metas[b.dataset.meta];
  config = {...config, metas}; saveLocalState(); render();
});

kList.addEventListener('click', e=>{
  const b = e.target.closest('button[data-paga]'); if(!b) return;
  config = {...config, faturasPagas:{...(config.faturasPagas||{}), [b.dataset.paga]:true}};
  saveLocalState(); render(); showToast('Fatura marcada como paga ✓');
});

// ---- Atenção: o que não bate nos números ----
function renderInsights(){
  const warns = dataWarnings(transactions, selectedMonth);
  insightsPanel.hidden = !warns.length;
  insightList.innerHTML = warns.map(w=>{
    const label = w.fix==='fatura-paga' || w.fix==='parcelas-datas' || w.fix==='categoria-cartao' ? 'Corrigir' : w.fix==='reanalisar' ? 'Reanalisar' : w.fix==='classificar' ? 'Classificar' : '';
    return `<div class="insight ${w.level}"><span>${escapeHtml(w.text)}</span>`
      + (label ? `<button type="button" data-fix="${w.fix}" data-ids="${escapeHtml((w.fixIds||[]).join(','))}">${label}</button>` : '') + '</div>';
  }).join('');
}
insightList.addEventListener('click', e=>{
  const b = e.target.closest('button[data-fix]'); if(!b) return;
  if(b.dataset.fix==='fatura-paga'){
    const ids = new Set(b.dataset.ids.split(',').filter(Boolean));
    transactions = transactions.map(t=>ids.has(t.id) ? {...t, categoria:'Fatura paga'} : t);
    saveLocalState(); render(); showToast('Pagamento da fatura marcado: não conta mais em dobro ✓');
  }else if(b.dataset.fix==='parcelas-datas'){
    const r = fixInstallmentDates(transactions);
    transactions = r.transactions; saveLocalState(); render();
    showToast(`${r.changed} parcela(s) levada(s) para a data da fatura ✓`, 3500);
  }else if(b.dataset.fix==='categoria-cartao'){
    const r = fixCartaoCategory(transactions, b.dataset.ids.split(',').filter(Boolean), categoryRules);
    transactions = r.transactions; saveLocalState(); render();
    showToast(`${r.changed} lançamento(s) saíram da categoria "Cartão" ✓`, 3500);
  }else if(b.dataset.fix==='classificar') openOutros();
  else if(b.dataset.fix==='reanalisar') reanalisar();
});
function reanalisar(){
  const r = recategorize(transactions, categoryRules);
  if(!r.changed){ showToast('Tudo já está classificado: nada para mudar', 3200); return; }
  const groups = {};
  r.changes.forEach(c=>{ const k = `${c.de} → ${c.para}`; groups[k] = (groups[k]||0)+1; });
  const byId = new Map(transactions.map(t=>[t.id,t]));
  const novosNeutros = r.changes.filter(c=>NEUTRAL_CATEGORIES.includes(c.para) && !NEUTRAL_CATEGORIES.includes(c.de));
  const totalNeutros = sum(novosNeutros, c=>Number((byId.get(c.id)||{}).valor)||0);
  const resumo = Object.entries(groups).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([k,n])=>`${n}× ${k}`).join(String.fromCharCode(10));
  const NL = String.fromCharCode(10);
  if(!window.confirm(`Reanalisar vai mudar a categoria de ${r.changed} lançamento(s):${NL}${NL}${resumo}${NL}${NL}${novosNeutros.length ? `Atenção: ${novosNeutros.length} deles (${fmt(totalNeutros)}) passam a NÃO contar como gasto nem ganho.${NL}${NL}` : ''}Os que você corrigiu à mão não mudam. Continuar?`)) return;
  transactions = r.transactions; saveLocalState(); render();
  showToast(`${r.changed} lançamento(s) reclassificado(s) ✓`, 3200);
}
btnReanalisar.addEventListener('click', ()=>{ moreSheet.close(); reanalisar(); });

// ---- Classificar o que está em "Outros": agrupa por estabelecimento, você escolhe a categoria uma vez ----
function outrosGroups(){
  const map = new Map();
  for(const t of transactions){
    if(isNeutral(t) || (t.categoria && t.categoria!=='Outros')) continue;
    const k = t.tipo + ':' + (merchantKey(t.descricao) || String(t.descricao||'').toLowerCase());
    const g = map.get(k) || {key:k, tipo:t.tipo, desc:t.descricao||'(sem descrição)', ids:[], total:0};
    g.ids.push(t.id); g.total += Number(t.valor)||0; map.set(k, g);
  }
  return [...map.values()].sort((a,b)=>b.total-a.total).slice(0,40);
}
let outrosCache = [];
function renderOutros(){
  outrosCache = outrosGroups();
  const total = sum(outrosCache, g=>g.total);
  outrosInfo.textContent = outrosCache.length
    ? `${outrosCache.length} grupo(s), ${fmt(total)} no total. Escolha a categoria de cada um: vale para todos os lançamentos parecidos, agora e nas próximas importações.`
    : 'Nada em "Outros". Tudo classificado 🎉';
  outrosList.innerHTML = outrosCache.map((g,i)=>{
    const opts = (g.tipo==='Entrada' ? CAT_ENTRADA : CAT_SAIDA).map(c=>`<option${c==='Outros'?' selected':''}>${escapeHtml(c)}</option>`).join('');
    return `<div class="outRow"><div class="outInfo"><b>${escapeHtml(g.desc)}</b><small>${g.ids.length}× · ${g.tipo==='Entrada'?'entrada':'saída'} · <span class="money">${fmt(g.total)}</span></small></div><select data-i="${i}" aria-label="Categoria de ${escapeHtml(g.desc)}">${opts}</select></div>`;
  }).join('');
}
function openOutros(){ moreSheet.close(); renderOutros(); outrosSheet.showModal(); }
outrosList.addEventListener('change', e=>{
  const sel = e.target.closest('select[data-i]'); if(!sel) return;
  const g = outrosCache[Number(sel.dataset.i)]; const categoria = sel.value;
  if(!g || categoria==='Outros') return;
  const ids = new Set(g.ids);
  transactions = transactions.map(t=>ids.has(t.id) ? {...t, categoria, manual:true} : t);
  const key = ruleKey(g.desc, g.tipo);
  if(key.length>8) categoryRules = {...categoryRules, [key]:categoria};
  saveLocalState(); render(); renderOutros();
  showToast(`${g.ids.length} lançamento(s) → ${categoria} ✓`);
});
btnOutros.addEventListener('click', openOutros);
btnCloseOutros.addEventListener('click', ()=>outrosSheet.close());

// ---- Parcelas já lançadas que ainda vão vencer ----
// Parcelas do celular: o número informado cai 1 a cada virada de mês (parcelasDesde = mês em que foi informado).
function celularRestantes(){
  const desde = config.parcelasDesde || curMonth();
  const [y1,m1] = desde.split('-').map(Number), [y2,m2] = curMonth().split('-').map(Number);
  const passados = Math.max((y2-y1)*12 + (m2-m1), 0);
  return Math.max((Number(config.parcelasRestantes)||0) - passados, 0);
}
// Parcelas: uma linha por item. As do cartão saem das faturas importadas e somem sozinhas quando o mês passa.
function renderParcelas(){
  const sch = installmentSchedule(transactions, curMonth(), 6, false, curMonth());
  const cel = celularRestantes();
  const linhas = [];
  // Se a parcela do celular já vem na fatura (categoria Celular com "n/total"), não repete a linha manual.
  const celularNaFatura = transactions.some(t=>t.categoria==='Celular' && t.tipo==='Saída' && parseInstallment(t.descricao));
  if(config.celular>0 && !celularNaFatura) linhas.push(`<div><span>Celular</span><b class="money">${cel ? `${cel}× ${fmt(config.celular)}` : 'quitado'}</b></div>`);
  // nome sem o "3/10" e sem o "Parcela" que vem nas faturas importadas
  const nomeParcela = d => d.replace(/\s*\d{1,2}\s*\/\s*\d{1,2}\s*$/,'').replace(/[\s\-–·]*\b(parcela|parc)\.?\s*$/i,'').trim();
  sch.itens.slice(0,3).forEach(i=>linhas.push(`<div><span title="${escapeHtml(i.descricao)}">${escapeHtml(nomeParcela(i.descricao))}</span><b class="money">${i.restantes}× ${fmt(i.valor)}</b></div>`));
  subscriptions(transactions).forEach(s=>linhas.push(`<div><span title="${escapeHtml(s.descricao)}">${escapeHtml(s.descricao)} (assinatura)</span><b class="money">todo mês ${fmt(s.valor)}</b></div>`));
  if(sch.itens.length>3) linhas.push(`<div><span>Total que falta (+${sch.itens.length-3} compra${sch.itens.length-3===1?'':'s'})</span><b class="money">${fmt(sch.total)}</b></div>`);
  parcelasPanel.hidden = !linhas.length;
  pfList.innerHTML = linhas.join('');
}

// ---- Dados de exemplo (100% fictícios) ----
const SAMPLE_PREFIX = 'demo_';
function hasSampleData(){ return transactions.some(t=>String(t.id).startsWith(SAMPLE_PREFIX)); }
function buildSampleTransactions(month){
  const at = day => `${month}-${pad2(day)}`;
  const rows = [
    ['Salário',                  3200,    'Entrada', 'Salário',       'Pix',       'Sim', 5],
    ['Vale-refeição',             616,    'Entrada', 'VR',            'Benefício', 'Sim', 5, 'demo_vr1'],
    ['Vale-transporte',           264,    'Entrada', 'VT',            'Benefício', 'Sim', 5, 'demo_vr3'],
    ['Aluguel (minha parte)',     900,    'Saída',   'Moradia',       'Pix',       'Sim', 8],
    ['Mensalidade da faculdade',  650,    'Saída',   'Faculdade',     'Débito',    'Sim', 10],
    ['Parcela do celular',        180,    'Saída',   'Celular',       'Crédito',   'Sim', 12],
    ['Mercado do mês',            312.45, 'Saída',   'Alimentação',   'Débito',    'Sim', 14],
    ['Feira (dinheiro)',          35,     'Saída',   'Alimentação',   'Dinheiro',  'Sim', 15],
    ['Almoço no trabalho',         34.5,  'Saída',   'Alimentação',   'Benefício', 'Sim', 15, 'demo_vr1'],
    ['Recarga do transporte',      88,    'Saída',   'Transporte',    'Benefício', 'Sim', 15, 'demo_vr3'],
    ['Cinema e lanche',            86.9,  'Saída',   'Lazer',         'Crédito',   'Sim', 16],
    ['Transporte por aplicativo',  38.7,  'Saída',   'Transporte',    'Crédito',   'Sim', 18],
    ['Pagamento da fatura',       420,    'Saída',   'Fatura paga',   'Pix',       'Não', 20],
    ['Aporte mensal',             300,    'Saída',   'Investimentos', 'Pix',       'Sim', 21],
    ['Guardar na reserva',        150,    'Saída',   'Reserva',       'Pix',       'Sim', 22],
  ];
  return rows.map(([descricao,valor,tipo,categoria,forma,pago,dia,conta],i)=>({
    id: `${SAMPLE_PREFIX}${month}_${i}`, descricao, valor, tipo, categoria, forma, pago, data: at(dia), ...(conta ? {conta} : {})
  }));
}
// O exemplo também mostra conta com saldo, cartão com fechamento, VR com 3 saldos e dois cofres. Só entra no lugar da
// configuração se ela ainda não tem contas nem cofres com valor; a anterior fica guardada e volta ao sair do exemplo.
const DEMO_CFG_KEY = 'meu-financeiro-config-antes-demo';
function sampleConfig(month){
  const desde = `${shiftMonth(month,-1)}-01`;
  const vr = (id, nome) => ({id, nome, tipo:'beneficio', grupo:'VR', saldoInicial:0, saldoData:desde});
  return {
    contas: [
      {id:'conta1', nome:'Conta', tipo:'conta', saldoInicial:1200, saldoData:desde},
      {id:'cartao1', nome:'Cartão', tipo:'cartao', limite:2500, fecha:3, vence:10},
      vr('demo_vr1','Refeição'), vr('demo_vr2','Alimentação'), vr('demo_vr3','Mobilidade'),
      {id:'demo_carteira', nome:'Carteira', tipo:'dinheiro', saldoInicial:80, saldoData:desde},
    ],
    cofres: [
      {id:'cofre1', nome:'Reserva de emergência', valor:1500, data:desde, em:0, cdi:100, emergencia:true},
      {id:'demo_cofre2', nome:'Patrimônio', valor:600, data:desde, em:0, cdi:110, patrimonio:true},
    ],
  };
}
function configVazia(){
  const contas = Array.isArray(config.contas) ? config.contas : [], cofres = Array.isArray(config.cofres) ? config.cofres : [];
  return !contas.some(e=>Number(e.saldoInicial) || Number(e.limite) || e.tipo==='beneficio') && !cofres.some(c=>Number(c.valor)>0);
}
function loadSampleData(){
  const month = curMonth();
  transactions = [...buildSampleTransactions(shiftMonth(month,-1)), ...buildSampleTransactions(month)];
  firstUseMonthValue = shiftMonth(month,-1);
  if(configVazia()){
    try{ localStorage.setItem(DEMO_CFG_KEY, JSON.stringify(config)); }catch(e){ /* sem espaço: segue sem guardar */ }
    config = {...config, ...sampleConfig(month)};
    fillCfgForm();
  }
  saveLocalState(); setMonth(month);
}
btnWelcomeSample.addEventListener('click', ()=>{ loadSampleData(); showToast('Dados de exemplo carregados ✓'); });
btnSample.addEventListener('click', ()=>{
  moreSheet.close();
  if(transactions.length){ showToast('Já existem lançamentos. Limpe-os antes de carregar o exemplo.'); return; }
  loadSampleData();
  showToast('Dados de exemplo carregados ✓');
});
btnExitDemo.addEventListener('click', ()=>{
  transactions = transactions.filter(t=>!String(t.id).startsWith(SAMPLE_PREFIX));
  try{
    const antes = JSON.parse(localStorage.getItem(DEMO_CFG_KEY)||'null');
    if(antes){ config = antes; localStorage.removeItem(DEMO_CFG_KEY); ensureEntities(); ensureReserva(); fillCfgForm(); }
  }catch(e){ /* configuração anterior ilegível: fica a atual */ }
  saveLocalState(); render();
  showToast('Dados de exemplo removidos');
});

// ---- Backup: folha de compartilhar (iPhone: Arquivos/iCloud) ou download ----
const LAST_BACKUP_KEY = 'meu-financeiro-last-backup';
function lastBackup(){ try{ return localStorage.getItem(LAST_BACKUP_KEY); }catch(e){ return null; } }
function updateBackupChip(){
  const s = backupStatus(lastBackup(), transactions.length>0, todayISO());
  const attention = (s.level==='nunca' || s.level==='atrasado') && !hasSampleData();
  backupNotice.hidden = !attention;
  backupNoticeText.textContent = s.level==='nunca' ? 'Você ainda não fez backup dos seus dados.' : `Seu último backup foi há ${s.days} dias.`;
  backupSub.textContent = s.level==='nunca' ? 'Nenhum backup feito ainda'
    : s.level==='vazio' ? 'Salva um arquivo JSON (Arquivos, iCloud)'
    : s.days===0 ? 'Último backup: hoje' : `Último backup: há ${s.days} dia${s.days===1?'':'s'}`;
}
async function doBackup(){
  const backup = {version:1, exportedAt:new Date().toISOString(), config, transactions, firstUseMonth:firstUseMonthValue, rules:categoryRules};
  const content = JSON.stringify(backup,null,2);
  const name = `meu-financeiro-backup-${todayISO()}.json`;
  try{
    const file = new File([content], name, {type:'application/json'});
    if(navigator.canShare && navigator.canShare({files:[file]})){
      await navigator.share({files:[file], title:'Backup do Meu Financeiro'});
    }else{
      downloadFile(name, content, 'application/json');
    }
  }catch(e){
    if(e && e.name==='AbortError') return; // a pessoa fechou a folha de compartilhamento
    console.warn('Compartilhamento indisponível; baixando o arquivo', e);
    downloadFile(name, content, 'application/json');
  }
  try{ localStorage.setItem(LAST_BACKUP_KEY, todayISO()); }catch(e){}
  updateBackupChip();
  showToast('Backup criado ✓');
}
function downloadFile(filename, content, type){
  const blob = new Blob([content], {type});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  URL.revokeObjectURL(url);
}
btnBackupJson.addEventListener('click', ()=>{ moreSheet.close(); doBackup(); });
btnBackupChip.addEventListener('click', doBackup);
btnRestoreJson.addEventListener('click', ()=>{ moreSheet.close(); jsonInput.click(); });
jsonInput.addEventListener('change', async e=>{
  const file = e.target.files[0]; if(!file) return;
  try{
    const backup = JSON.parse(await file.text());
    if(!backup || !Array.isArray(backup.transactions) || !backup.config) throw new Error('Formato inválido');
    pendingRestore = backup;
    restoreSummary.textContent = `${backup.transactions.length} lançamento(s) e as configurações foram encontrados no backup. Os dados atuais serão substituídos.`;
    restoreModal.showModal();
  }catch(err){ showToast('Backup JSON inválido'); }
  e.target.value = '';
});
btnCancelRestore.addEventListener('click', ()=>{ pendingRestore=null; restoreModal.close(); });
btnConfirmRestore.addEventListener('click', ()=>{
  if(!pendingRestore) return;
  config = {...config, ...pendingRestore.config};
  transactions = pendingRestore.transactions;
  if(pendingRestore.firstUseMonth) firstUseMonthValue = pendingRestore.firstUseMonth;
  categoryRules = pendingRestore.rules && typeof pendingRestore.rules==='object' ? pendingRestore.rules : {};
  saveLocalState();
  pendingRestore = null;
  restoreModal.close();
  fillCfgForm();
  setMonth(selectedMonth);
  showToast('Backup restaurado ✓');
});

// ---- Limpar ----
btnClearData.addEventListener('click', ()=>{ moreSheet.close(); clearModal.showModal(); });
btnCancelClear.addEventListener('click', ()=>clearModal.close());
btnConfirmClear.addEventListener('click', ()=>{
  transactions = [];
  saveLocalState();
  clearModal.close();
  render();
  showToast('Lançamentos limpos ✓');
});

// ---- Importação: extrato do banco (OFX ou CSV) ou planilha (.xlsx) ----
const { decodeBytes, parseBankCSV, parseOFX, parsePdfStatement, pdfItemsToLines, bankTransactions, markDuplicates } = FinLib;

// Leitor de PDF (pdf.js), carregado só quando alguém importa um PDF. Versão fixa e verificada por SRI.
const PDFJS_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
const PDFJS_SRI = {
  'pdf.min.js':'sha512-q+4liFwdPC/bNdhUpZx6aXDx/h77yEQtn4I1slHydcbZK34nLaR3cAeYSJshoxIOq3mjEf7xJE8YWIUHMn+oCQ==',
  'pdf.worker.min.js':'sha512-BbrZ76UNZq5BhH7LL7pn9A4TKQpQeNCHOo65/akfelcIBbcVvYWOFQKPXIrykE3qZxYjmDX573oa4Ywsc7rpTw=='
};
let pdfjsReady = null;
function loadPdfjs(){
  if(pdfjsReady) return pdfjsReady;
  pdfjsReady = new Promise((resolve, reject)=>{
    if(window.pdfjsLib) return resolve(window.pdfjsLib);
    const s = document.createElement('script');
    s.src = PDFJS_BASE + 'pdf.min.js'; s.integrity = PDFJS_SRI['pdf.min.js']; s.crossOrigin = 'anonymous'; s.referrerPolicy = 'no-referrer';
    s.onload = async ()=>{
      try{
        const res = await fetch(PDFJS_BASE + 'pdf.worker.min.js', {integrity:PDFJS_SRI['pdf.worker.min.js'], mode:'cors', referrerPolicy:'no-referrer'});
        if(!res.ok) throw new Error('worker');
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(await res.blob());
        resolve(window.pdfjsLib);
      }catch(e){ reject(new Error('pdf-lib')); }
    };
    s.onerror = ()=>reject(new Error('pdf-lib'));
    document.head.appendChild(s);
  }).catch(e=>{ pdfjsReady = null; throw e; });
  return pdfjsReady;
}
async function readPdfLines(buf){
  const pdfjs = await loadPdfjs();
  let password;
  for(let attempt=0; attempt<2; attempt++){
    const task = pdfjs.getDocument({data:new Uint8Array(buf.slice(0)), password, isEvalSupported:false});
    try{
      const doc = await task.promise;
      const lines = [];
      for(let p=1; p<=Math.min(doc.numPages, 40); p++){
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        lines.push(...pdfItemsToLines(content.items));
      }
      return lines;
    }catch(err){
      if(err && err.name==='PasswordException'){
        // A senha só é usada para abrir este arquivo e não é guardada.
        password = window.prompt('Este PDF tem senha. Digite a senha para abrir (ela não é salva):');
        if(!password) throw new Error('pdf-senha');
        continue;
      }
      throw err;
    }
  }
  throw new Error('pdf-senha');
}
let importSource = null; // { kind:'bank', parsed } ou { kind:'xlsx', items }
let importIgnored = 0;

btnImport.addEventListener('click', ()=>{ moreSheet.close(); fileInput.click(); });

function readXlsx(buf){
  const wb = XLSX.read(buf, {type:'array', cellDates:true});
  const sheetName = wb.SheetNames.find(n => normalizeImportText(n).includes('lancamento')) || wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {defval:''});
  const items = [];
  for(const row of rows){
    const keys = Object.keys(row).reduce((acc,k)=>{acc[normalizeImportText(k)]=row[k];return acc;},{});
    const descricao = keys.descricao || keys.descricao_do_lancamento || '';
    const parsedValue = parseImportNumber(keys.valor ?? keys.valores ?? '');
    if(!descricao || !Number.isFinite(parsedValue)) continue;
    const tipoRaw = normalizeImportText(keys.tipo);
    const tipoImportado = tipoRaw === 'saida' || tipoRaw === 'debito' ? 'Saída' : tipoRaw === 'entrada' ? 'Entrada' : (parsedValue<0 ? 'Saída' : 'Entrada');
    const pagoRaw = normalizeImportText(keys.pago || keys.pago_sim_nao || 'sim');
    items.push({ descricao:String(descricao).trim(), valor:Math.abs(parsedValue), tipo:tipoImportado,
      categoria:String(keys.categoria || 'Outros').trim() || 'Outros', forma:String(keys.forma_de_pagamento || keys.forma || 'Outro').trim() || 'Outro',
      pago:pagoRaw.startsWith('n') ? 'Não' : 'Sim', data:parseImportDate(keys.data) });
  }
  return items;
}

// ---- Importação: para qual conta ou cartão vai ----
function fillImportConta(){
  const ents = entitiesOf(config);
  importContaRow.hidden = ents.length<=2;
  importConta.innerHTML = ents.map(e=>`<option value="${escapeHtml(e.id)}">${escapeHtml(entityLabel(e))} (${e.tipo==='cartao'?'cartão':e.tipo==='beneficio'?'benefício':e.tipo==='dinheiro'?'dinheiro':'conta'})</option>`).join('');
  const first = ents.find(e=>e.tipo===(importCard.checked ? 'cartao' : 'conta'));
  importConta.value = first.id;
}
function importEntity(){
  const ents = entitiesOf(config);
  return ents.find(e=>e.id===importConta.value) || ents.find(e=>e.tipo===(importCard.checked ? 'cartao' : 'conta'));
}
importCard.addEventListener('change', ()=>{ fillImportConta(); importFaturaMes.value = ''; });
importConta.addEventListener('change', ()=>{
  const ent = importEntity(); importCard.checked = ent.tipo==='cartao'; importFaturaMes.value = ''; renderImportPreview();
});

function buildImportList(){
  if(!importSource) return [];
  const list = importSource.kind==='xlsx' ? importSource.items
    : bankTransactions(importSource.parsed.items, {invert:importInvert.checked, isCard:importCard.checked, rules:categoryRules});
  importIgnored = importSource.kind==='xlsx' ? 0 : importSource.parsed.items.length - list.length;
  const card = importSource.kind==='bank' && importCard.checked;
  importFaturaRow.hidden = !card;
  let tagged = list;
  if(card){
    const ents = entitiesOf(config), ent = importEntity();
    if(!importFaturaMes.value){ const sug = suggestFatura(list, entityConfig(ent, config, ents)); if(sug) importFaturaMes.value = sug; }
    const tag = importFaturaMes.value;
    if(tag) tagged = list.map(t=>({...t, fatura:tag}));
  }
  if(importSource.kind==='bank' && !importContaRow.hidden){ const ent = importEntity(); tagged = tagged.map(t=>({...t, conta:ent.id, ...(ent.tipo==='beneficio' ? {forma:'Benefício'} : {})})); }
  return markDuplicates(transactions, tagged);
}
function renderImportPreview(){
  const all = buildImportList();
  const fresh = all.filter(i=>!i.duplicado);
  const dups = all.length - fresh.length;
  pendingImport = fresh;
  pendingUpdates = all.filter(i=>i.duplicado && i.existingId && i.fatura);
  const totalIn = sum(fresh, t=>(t.tipo==='Entrada' && !isNeutral(t)) ? (Number(t.valor)||0) : 0);
  const totalOut = sum(fresh, t=>(t.tipo==='Entrada' || isNeutral(t)) ? 0 : (Number(t.valor)||0));
  const warns = importSource && importSource.kind==='bank' ? importSanity(fresh, {isCard:importCard.checked}) : [];
  const pdfParsed = importSource && importSource.pdf ? importSource.parsed : null;
  const updText = pendingUpdates.length ? ` ${pendingUpdates.length} lançamento(s) que já existem serão atualizados para a fatura que vence em ${importFaturaMes.value} (isso junta a fatura no lugar certo).` : '';
  const ignoredText = updText + (importIgnored ? ` ${importIgnored} pagamento(s) de fatura ignorado(s), pois já aparecem como saída na conta.` : '')
    + (pdfParsed ? ` PDF lido pelo texto: confira cada linha.` + (pdfParsed.uncertain ? ` Em ${pdfParsed.uncertain} item(ns) o PDF não indica entrada ou saída e marquei como saída.` : '') : '');
  if(!all.length && !importIgnored){
    const p = importSource && importSource.kind==='bank' ? importSource.parsed : null;
    importSummary.textContent = !p ? 'Nenhum lançamento válido encontrado.'
      : p.error==='pdf'
        ? 'Li o PDF, mas não reconheci lançamentos nele (precisa ser um PDF com texto, não foto).' + (p.shapes && p.shapes.length ? ` Formato das linhas: ${p.shapes.join(' | ')}. Me passe só isso para eu ajustar.` : '')
      : p.error==='colunas'
        ? 'Não reconheci as colunas deste CSV (preciso de data, descrição e valor).' + (p.header && p.header.length ? ` Colunas que encontrei: ${p.header.join(' | ')}. Me passe só esses nomes para eu ajustar.` : '')
        : 'Não encontrei lançamentos neste arquivo.';
  }else if(!fresh.length){
    importSummary.textContent = (dups ? `Os ${dups} lançamento(s) deste arquivo já estão no app. Nada novo para importar.` : 'Nada novo para importar.') + ignoredText;
  }else{
    importSummary.textContent = `${fresh.length} lançamento(s) novo(s)` + (dups ? ` · ${dups} já existe(m) e será(ão) ignorado(s)` : '')
      + `. Entradas ${fmt(totalIn)}, saídas ${fmt(totalOut)}.${ignoredText} Confira antes de salvar; se estiver trocado, use as opções abaixo.`;
  }
  importSummary.innerHTML = escapeHtml(importSummary.textContent) + warns.map(w=>`<br><b>⚠</b> ${escapeHtml(w)}`).join('');
  importPreview.innerHTML = fresh.length
    ? `<table class="previewTable"><thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Valor</th></tr></thead><tbody>${fresh.slice(0,20).map(item=>`<tr><td>${escapeHtml(item.data ? item.data.slice(8,10)+'/'+item.data.slice(5,7) : '—')}</td><td>${escapeHtml(item.descricao)}</td><td>${escapeHtml(item.categoria)}</td><td>${item.tipo==='Entrada'?'+':'−'} ${fmt(item.valor)}</td></tr>`).join('')}</tbody></table>${fresh.length>20?'<div class="hint">Mostrando os 20 primeiros itens.</div>':''}`
    : '<div class="empty">Nada novo para importar.</div>';
  btnConfirmImport.disabled = fresh.length===0 && pendingUpdates.length===0;
}
importCard.addEventListener('change', renderImportPreview);
importInvert.addEventListener('change', renderImportPreview);
importFaturaMes.addEventListener('change', renderImportPreview);

fileInput.addEventListener('change', async e=>{
  const file = e.target.files[0]; e.target.value = '';
  if(!file) return;
  if(file.size > 8*1024*1024){ showToast('Arquivo grande demais (máximo 8 MB)'); return; }
  try{
    const name = file.name.toLowerCase();
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf.slice(0,4));
    const isPdf = head[0]===0x25 && head[1]===0x50 && head[2]===0x44 && head[3]===0x46; // %PDF
    const isZip = head[0]===0x50 && head[1]===0x4B && !/\.(xlsx|xls)$/.test(name);
    if(isPdf || /\.pdf$/.test(name)){
      showToast('Lendo o PDF…', 8000);
      const parsed = parsePdfStatement(await readPdfLines(buf));
      toast.classList.remove('show');
      importSource = {kind:'bank', parsed, pdf:true};
      importCard.checked = Boolean(parsed.cardHint);
      importInvert.checked = Boolean(parsed.invertHint);
      importOptions.hidden = false; importFaturaMes.value = ''; fillImportConta();
      renderImportPreview();
      importModal.showModal();
      return;
    }
    if(isZip || /\.zip$/.test(name)){ showToast('Este arquivo é um ZIP. Abra-o e escolha o OFX ou CSV de dentro', 5000); return; }
    if(/\.(xlsx|xls)$/.test(name)){
      importSource = {kind:'xlsx', items:readXlsx(buf)};
      importOptions.hidden = true;
    }else{
      const text = decodeBytes(buf);
      const parsed = /<OFX>|OFXHEADER/i.test(text) ? parseOFX(text) : parseBankCSV(text);
      importSource = {kind:'bank', parsed};
      importCard.checked = Boolean(parsed.cardHint);
      importInvert.checked = Boolean(parsed.invertHint);
      importOptions.hidden = false; importFaturaMes.value = ''; fillImportConta();
    }
    renderImportPreview();
    importModal.showModal();
  }catch(err){
    console.error(err && err.name);
    showToast(err && err.message==='pdf-senha' ? 'PDF protegido: senha não aceita' : err && err.message==='pdf-lib' ? 'Não consegui carregar o leitor de PDF (precisa de internet na primeira vez)' : 'Não foi possível ler o arquivo', 5000);
  }
});
btnCancelImport.addEventListener('click', ()=>{ pendingImport=[]; pendingUpdates=[]; importSource=null; importModal.close(); });
btnConfirmImport.addEventListener('click', ()=>{
  const items = pendingImport; pendingImport = []; importSource = null;
  const ups = pendingUpdates; pendingUpdates = [];
  ups.forEach(u=>{
    const tx = transactions.find(x=>x.id===u.existingId); if(!tx) return;
    tx.fatura = u.fatura;
    if(u.dataOriginal && tx.data===u.dataOriginal){ tx.dataOriginal = u.dataOriginal; tx.data = u.data; }
  });
  items.forEach((item,i)=>{
    const {duplicado, ...t} = item;
    t.id = 'tx_' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2,6);
    transactions.push(t);
  });
  saveLocalState();
  const months = items.map(t=>(t.data||'').slice(0,7)).filter(Boolean).sort();
  const target = months.includes(selectedMonth) ? selectedMonth : (months[months.length-1] || selectedMonth);
  importModal.close();
  setMonth(target);
  if(items.length) goTab('lanc');
  showToast(items.length || ups.length ? `${items.length} importado(s)${ups.length ? ', '+ups.length+' atualizado(s)' : ''} ✓` : 'Nenhum lançamento importado');
});

// ---- Exportar planilha ----
btnExport.addEventListener('click', ()=>{
  moreSheet.close();
  const sorted = [...transactions].sort((a,b)=> (a.data||'').localeCompare(b.data||''));
  const rows = sorted.map(t=>({Data:t.data||'', Tipo:t.tipo||'', Categoria:t.categoria||'', Descrição:t.descricao||'',
    Valor:Number(t.valor)||0, 'Forma de pagamento':t.forma||'', 'Pago?':t.pago||''}));
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Lançamentos');
  const out = XLSX.write(wb, {bookType:'xlsx', type:'base64'});
  const bin = atob(out); const bytes = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
  const blob = new Blob([bytes], {type:'application/octet-stream'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href=url; a.download='lancamentos-financeiro.xlsx'; a.click();
  URL.revokeObjectURL(url);
});

// ---- Menu "Mais", tema e privacidade ----
btnMore.addEventListener('click', ()=>{ updateBackupChip(); syncThemeSeg(); moreSheet.showModal(); });
btnCloseMore.addEventListener('click', ()=>moreSheet.close());

const THEME_KEY = 'meu-financeiro-theme';
function currentTheme(){ const t = document.documentElement.dataset.theme; return t==='light'||t==='dark' ? t : 'auto'; }
function syncThemeSeg(){ themeSeg.querySelectorAll('button').forEach(b=>b.classList.toggle('on', b.dataset.theme===currentTheme())); }
themeSeg.querySelectorAll('button').forEach(b=>b.addEventListener('click', ()=>{
  const mode = b.dataset.theme;
  if(mode==='auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = mode;
  try{ if(mode==='auto') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, mode); }catch(e){}
  syncThemeSeg();
}));

const PRIVACY_KEY = 'meu-financeiro-privacy';
function applyPrivacy(on){
  document.body.classList.toggle('privacy', on);
  btnPrivacy.setAttribute('aria-pressed', String(on));
  btnPrivacy.setAttribute('aria-label', on ? 'Mostrar valores' : 'Ocultar valores');
  btnPrivacy.innerHTML = `<svg class="ic"><use href="#${on ? 'i-eye-off' : 'i-eye'}"/></svg>`;
}
btnPrivacy.addEventListener('click', ()=>{
  const on = !document.body.classList.contains('privacy');
  try{ localStorage.setItem(PRIVACY_KEY, on ? '1' : '0'); }catch(e){}
  applyPrivacy(on);
});

// ---- Aviso de instalação no iPhone (Safari fora da tela de início) ----
const IOS_HINT_KEY = 'meu-financeiro-ios-hint';
function isIOS(){ return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1); }
function isStandalone(){ return navigator.standalone===true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches); }
function maybeShowIosHint(forced){
  let dismissed = false; try{ dismissed = localStorage.getItem(IOS_HINT_KEY)==='1'; }catch(e){}
  iosHint.hidden = !(forced || (isIOS() && !isStandalone() && !dismissed));
}
btnIosHintClose.addEventListener('click', ()=>{
  try{ localStorage.setItem(IOS_HINT_KEY, '1'); }catch(e){}
  iosHint.hidden = true;
});

// ---- Render geral ----

// ---- Sincronização entre aparelhos (criptografada; veja docs/sincronizacao.md) ----
const APP_VERSION = 'v42'; // igual ao cache do sw.js
const SYNC_KEY = 'meu-financeiro-sync';
let syncCfg = null, syncTimer = null, syncBusy = false, syncMsg = {text:'', err:false};
function loadSyncCfg(){ try{ syncCfg = JSON.parse(localStorage.getItem(SYNC_KEY)||'null'); }catch(e){ syncCfg = null; } }
function saveSyncCfg(){ try{ if(syncCfg) localStorage.setItem(SYNC_KEY, JSON.stringify(syncCfg)); else localStorage.removeItem(SYNC_KEY); }catch(e){} }
const syncWhen = at => new Date(at).toLocaleString('pt-BR', {dateStyle:'short', timeStyle:'short'});
function syncErrorText(e){
  const m = e && e.message || '';
  if(m==='senha-incorreta') return 'A senha de criptografia não confere com a do outro aparelho.';
  if(m==='sem-dados') return 'Não encontrei dados com este código. Confira o código.';
  if(m==='conflito') return 'Dois aparelhos gravaram ao mesmo tempo. Tente de novo.';
  if(m==='http-401' || m==='http-403') return 'O Supabase recusou a chave. Confira o endereço e a chave pública.';
  if(m==='http-404') return 'O Supabase não achou as funções mf_get e mf_put. Confira: 1) o SQL deu Success (Run) no SQL Editor DESTE projeto; 2) o Project URL é deste mesmo projeto; 3) em Project Settings → Data API, a API está ligada e o schema public está exposto. Depois espere 1 minuto e tente de novo.';
  if(e && e.name==='TypeError') return 'Sem conexão com o servidor. Confira a internet e o endereço.';
  return 'Não foi possível sincronizar agora.';
}
function renderSync(){
  appVersion.textContent = `Versão do app: ${APP_VERSION}`;
  const on = Boolean(syncCfg);
  syncOff.hidden = on; syncOn.hidden = !on;
  syncSub.textContent = !on ? 'Notebook e celular, com criptografia'
    : syncBusy ? 'Sincronizando…' : syncCfg.error ? 'Ativa · com erro' : syncCfg.last ? `Ativa · última: ${syncWhen(syncCfg.last)}` : 'Ativa';
  const text = syncBusy ? 'Sincronizando…' : on ? (syncCfg.error ? syncErrorText({message:syncCfg.error}) + (syncCfg.errorDetail ? ` [${syncCfg.errorDetail}]` : '') : syncCfg.last ? `Última sincronização: ${syncWhen(syncCfg.last)}` : '') : syncMsg.text;
  syncStatus.textContent = text; syncStatus.classList.toggle('err', Boolean(on ? syncCfg.error : syncMsg.err));
  if(on) syncCodeShow.value = FinSync.makePairCode({url:syncCfg.url, key:syncCfg.key, id:syncCfg.id});
}
function getSyncState(){ return {transactions, tombstones, config, configUpdatedAt, configStamps, rules:categoryRules}; }
async function applyMerged(merged){
  const m = FinSync.mergeStates(getSyncState(), merged); // reaplica o que você mexeu durante o envio
  transactions = [...transactions.filter(t=>String(t.id).startsWith('demo_')), ...m.transactions];
  tombstones = m.tombstones; config = {...DEFAULT_CONFIG, ...m.config}; ensureEntities(); ensureReserva(); configUpdatedAt = m.configUpdatedAt; configStamps = m.configStamps || {}; categoryRules = m.rules;
  resetSnapshots(); persistRaw(); fillCfgForm(); render();
}
async function runSync(){
  if(!syncCfg || syncBusy) return;
  syncBusy = true; renderSync();
  try{
    const key = await FinSync.importKey(syncCfg.keyB64);
    const client = FinSync.createClient({url:syncCfg.url, key:syncCfg.key});
    const r = await FinSync.syncOnce({client, key, syncId:syncCfg.id, getLocal:getSyncState, applyMerged});
    syncCfg.last = r.at; delete syncCfg.error; delete syncCfg.errorDetail;
  }catch(e){ syncCfg.error = (e && e.message) || 'erro'; syncCfg.errorDetail = e && e.code ? `${e.code}: ${e.detail||''}` : ''; if(e && e.name==='TypeError') syncCfg.error = 'TypeError'; console.warn('sincronização falhou:', e && e.message); }
  syncBusy = false; saveSyncCfg(); renderSync();
}
function scheduleSync(){
  if(!syncCfg) return;
  clearTimeout(syncTimer); syncTimer = setTimeout(runSync, 2500);
}
function mapSyncError(e){ return syncErrorText(e && e.name==='TypeError' ? {name:'TypeError'} : e) + (e && e.code ? ` [${e.code}: ${e.detail||''}]` : ''); }
async function activateSync({url, key, id, pass, joining}){
  const derived = await FinSync.deriveKey(pass, id);
  const keyB64 = await FinSync.exportKey(derived);
  if(joining){ // ao conectar, o código precisa apontar para dados que existem e a senha precisa abri-los
    const client = FinSync.createClient({url, key});
    const remote = await client.get(id);
    if(!remote) throw new Error('sem-dados');
    await FinSync.decryptJSON(derived, remote.data);
  }
  syncCfg = {url, key, id, keyB64};
  saveSyncCfg(); await runSync();
}
syncMode.querySelectorAll('button').forEach(b=>b.addEventListener('click', ()=>{
  syncMode.querySelectorAll('button').forEach(x=>x.classList.toggle('on', x===b));
  syncCreate.hidden = b.dataset.m!=='create'; syncJoin.hidden = b.dataset.m!=='join';
  syncMsg = {text:'', err:false}; renderSync();
}));
btnSyncCreate.addEventListener('click', async ()=>{
  const url = FinSync.normalizeUrl(syncUrl.value), key = syncKey.value.trim();
  if(!FinSync.validUrl(url) || !key){ syncMsg = {text:'Preencha o endereço (https://…) e a chave pública.', err:true}; renderSync(); return; }
  if(syncPass.value.length<8){ syncMsg = {text:'Use uma senha de pelo menos 8 caracteres.', err:true}; renderSync(); return; }
  if(syncPass.value!==syncPass2.value){ syncMsg = {text:'As duas senhas não são iguais.', err:true}; renderSync(); return; }
  syncUrl.value = url; syncMsg = {text:'Ativando…', err:false}; renderSync();
  try{ await activateSync({url, key, id:crypto.randomUUID(), pass:syncPass.value}); syncPass.value = syncPass2.value = ''; if(syncCfg && syncCfg.error){ const e = new Error(syncCfg.error); const d = syncCfg.errorDetail||''; e.code = d.split(':')[0]||undefined; e.detail = d.slice(d.indexOf(':')+1).trim(); syncCfg = null; saveSyncCfg(); throw e; } }
  catch(e){ syncCfg = null; saveSyncCfg(); syncMsg = {text:mapSyncError(e), err:true}; renderSync(); }
});
btnSyncJoin.addEventListener('click', async ()=>{
  const p = FinSync.parsePairCode(syncCode.value);
  if(!p){ syncMsg = {text:'Código inválido. Copie de novo, inteiro.', err:true}; renderSync(); return; }
  if(!syncPassJoin.value){ syncMsg = {text:'Digite a senha de criptografia.', err:true}; renderSync(); return; }
  syncMsg = {text:'Conectando…', err:false}; renderSync();
  try{ await activateSync({...p, pass:syncPassJoin.value, joining:true}); syncPassJoin.value = ''; syncCode.value = ''; if(syncCfg && syncCfg.error){ const e = new Error(syncCfg.error); const d = syncCfg.errorDetail||''; e.code = d.split(':')[0]||undefined; e.detail = d.slice(d.indexOf(':')+1).trim(); syncCfg = null; saveSyncCfg(); throw e; } }
  catch(e){ syncCfg = null; saveSyncCfg(); syncMsg = {text:mapSyncError(e), err:true}; renderSync(); }
});
btnSyncNow.addEventListener('click', runSync);
btnCopySql.addEventListener('click', async ()=>{
  try{ await navigator.clipboard.writeText(FinSync.SQL_SETUP); showToast('SQL copiado ✓ Cole no SQL Editor do Supabase', 4000); }
  catch(e){ showToast('Não consegui copiar. Abra docs/sincronizacao.sql no GitHub', 4500); }
});
btnSyncOff.addEventListener('click', ()=>{ syncCfg = null; saveSyncCfg(); syncMsg = {text:'Sincronização desativada neste aparelho.', err:false}; renderSync(); });
btnCopyCode.addEventListener('click', async ()=>{
  const code = syncCodeShow.value;
  try{
    if(navigator.share){ await navigator.share({text:code}); return; }
    await navigator.clipboard.writeText(code); showToast('Código copiado ✓');
  }catch(e){ if(e && e.name==='AbortError') return; syncCodeShow.select(); showToast('Selecione e copie o código'); }
});
btnSync.addEventListener('click', ()=>{ moreSheet.close(); renderSync(); syncSheet.showModal(); });
btnCloseSync.addEventListener('click', ()=>syncSheet.close());
document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='visible') scheduleSync(); });
window.addEventListener('online', scheduleSync);

function render(){
  monthText.textContent = cap(monthLabel(selectedMonth));
  controlMes.value = selectedMonth;
  demoBanner.hidden = !hasSampleData();
  populateFilters();
  renderGeral();
  renderEvolution();
  renderLancamentos();
  renderBudgetChart();
  renderMetas();
  updateBackupChip();
}

(function init(){
  try{
    loadLocalState();
    ensureReserva(); // também para quem ainda não tem nada salvo
    resetSnapshots();
    selectedMonth = curMonth();
    applyPrivacy(localStorage.getItem(PRIVACY_KEY)==='1');
    // pede ao navegador para não apagar os dados do site por falta de espaço (iOS/Android)
    if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});
  }catch(e){ console.error('init failed', e); }
  fillCfgForm();
  populateFilters();
  fMes.value = selectedMonth;
  loadSyncCfg(); renderSync();
  if(!localStorage.getItem(STORAGE_KEY) || JSON.stringify(JSON.parse(localStorage.getItem(STORAGE_KEY)||'{}').config?.cofres)!==JSON.stringify(config.cofres)) saveLocalState();
  render();
  scheduleSync();
  refreshCdi();
  // Atalhos de URL para apresentação: ?demo carrega os dados de exemplo; &tab=lanc|plan abre a aba;
  // &privacidade oculta os valores; &tema=claro|escuro força o tema sem gravá-lo.
  const params = new URLSearchParams(location.search);
  maybeShowIosHint(params.has('ios'));
  if(params.has('privacidade')) applyPrivacy(true);
  const temaParam = params.get('tema'); // só para apresentação; não grava a escolha
  if(temaParam==='claro') document.documentElement.dataset.theme = 'light';
  if(temaParam==='escuro') document.documentElement.dataset.theme = 'dark';
  if(params.has('demo') && !transactions.length) loadSampleData();
  const tabParam = params.get('tab');
  if(['geral','lanc','plan'].includes(tabParam)) goTab(tabParam);
})();
