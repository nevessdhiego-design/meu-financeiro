// Testes das funções puras de js/lib.js. Rodam com: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../js/lib.js');

test('fmt formata em reais, com sinal e duas casas', () => {
  assert.equal(lib.fmt(1234.5), 'R$ 1.234,50');
  assert.equal(lib.fmt(-80), '-R$ 80,00');
  assert.equal(lib.fmt(0), 'R$ 0,00');
});

test('pct formata percentual com uma casa', () => {
  assert.equal(lib.pct(0.25), '25%');
  assert.equal(lib.pct(0.9074), '90,7%');
});

test('escapeHtml neutraliza marcação e aspas', () => {
  assert.equal(lib.escapeHtml('<img src=x onerror="a()">'), '&lt;img src=x onerror=&quot;a()&quot;&gt;');
  assert.equal(lib.escapeHtml("a'b&c"), 'a&#39;b&amp;c');
});

test('todayISO e curMonth usam o fuso local, não UTC', () => {
  // 31/12/2026 23:30 no horário local: em UTC (UTC-3) já seria 2027
  const lateNight = new Date(2026, 11, 31, 23, 30);
  assert.equal(lib.todayISO(lateNight), '2026-12-31');
  assert.equal(lib.curMonth(lateNight), '2026-12');
});

test('shiftMonth atravessa anos', () => {
  assert.equal(lib.shiftMonth('2026-01', -1), '2025-12');
  assert.equal(lib.shiftMonth('2026-11', 3), '2027-02');
  assert.equal(lib.shiftMonth('2026-05', 0), '2026-05');
});

test('parseImportNumber entende formatos brasileiros e internacionais', () => {
  assert.equal(lib.parseImportNumber('R$ 1.234,56'), 1234.56);
  assert.equal(lib.parseImportNumber('12,5'), 12.5);
  assert.equal(lib.parseImportNumber('1234.56'), 1234.56);
  assert.equal(lib.parseImportNumber(42), 42);
  assert.ok(Number.isNaN(lib.parseImportNumber('')));
  assert.ok(Number.isNaN(lib.parseImportNumber(null)));
});

test('parseImportDate aceita dd/mm/aaaa, ISO, Date e número de série do Excel', () => {
  assert.equal(lib.parseImportDate('5/11/2026'), '2026-11-05');
  assert.equal(lib.parseImportDate('2026-11-05T10:00:00'), '2026-11-05');
  assert.equal(lib.parseImportDate(new Date(2026, 10, 5)), '2026-11-05');
  assert.equal(lib.parseImportDate(46331), '2026-11-05'); // série do Excel para 05/11/2026
});

test('normalizeImportText remove acento e vira chave com sublinhado', () => {
  assert.equal(lib.normalizeImportText('Forma de pagamento'), 'forma_de_pagamento');
  assert.equal(lib.normalizeImportText('  Descrição '), 'descricao');
  assert.equal(lib.normalizeImportText('Pago?'), 'pago');
});

test('monthlyTotals soma entradas e saídas por mês e preenche meses vazios', () => {
  const list = [
    { data: '2026-11-05', tipo: 'Entrada', valor: 3000 },
    { data: '2026-11-10', tipo: 'Saída', valor: 100.5 },
    { data: '2026-11-20', tipo: 'Saída', valor: 49.5 },
    { data: '2026-09-02', tipo: 'Saída', valor: 70 },
    { data: '2025-01-02', tipo: 'Saída', valor: 999 }, // fora da janela
    { data: '', tipo: 'Saída', valor: 5 },              // sem data
  ];
  const result = lib.monthlyTotals(list, '2026-11', 3);
  assert.deepEqual(result.map((r) => r.month), ['2026-09', '2026-10', '2026-11']);
  assert.deepEqual(result.map((r) => r.entradas), [0, 0, 3000]);
  assert.deepEqual(result.map((r) => r.saidas), [70, 0, 150]);
});

test('matchesSearch ignora acento e caixa e exige todos os termos', () => {
  const t = { descricao: 'Mensalidade da faculdade', categoria: 'Faculdade', forma: 'Débito' };
  assert.equal(lib.matchesSearch(t, ''), true);
  assert.equal(lib.matchesSearch(t, 'FACULDADE'), true);
  assert.equal(lib.matchesSearch(t, 'debito mensalidade'), true);
  assert.equal(lib.matchesSearch(t, 'mercado'), false);
  assert.equal(lib.matchesSearch({}, 'x'), false);
});

test('backupStatus: vazio, nunca, em dia e atrasado', () => {
  assert.deepEqual(lib.backupStatus(null, false, '2026-11-24'), { level: 'vazio', days: null });
  assert.deepEqual(lib.backupStatus(null, true, '2026-11-24'), { level: 'nunca', days: null });
  assert.deepEqual(lib.backupStatus('2026-11-20', true, '2026-11-24'), { level: 'em-dia', days: 4 });
  assert.deepEqual(lib.backupStatus('2026-11-10', true, '2026-11-24'), { level: 'em-dia', days: 14 });
  assert.deepEqual(lib.backupStatus('2026-11-09', true, '2026-11-24'), { level: 'atrasado', days: 15 });
});

test('daysBetween cruza meses e anos sem erro de fuso', () => {
  assert.equal(lib.daysBetween('2026-12-30', '2027-01-02'), 3);
  assert.equal(lib.daysBetween('2026-03-01', '2026-03-01'), 0);
});

test('dayLabel: Hoje, Ontem e data curta com dia da semana', () => {
  assert.equal(lib.dayLabel('2026-11-24', '2026-11-24'), 'Hoje');
  assert.equal(lib.dayLabel('2026-11-23', '2026-11-24'), 'Ontem');
  assert.equal(lib.dayLabel('', '2026-11-24'), 'Sem data');
  assert.ok(/12 de nov/.test(lib.dayLabel('2026-11-12', '2026-11-24')));
});

test('groupByDay agrupa por dia, do mais recente ao mais antigo, com saldo líquido', () => {
  const list = [
    { data: '2026-11-10', tipo: 'Saída', valor: 40 },
    { data: '2026-11-12', tipo: 'Entrada', valor: 100 },
    { data: '2026-11-10', tipo: 'Entrada', valor: 15 },
  ];
  const days = lib.groupByDay(list);
  assert.deepEqual(days.map((d) => d.date), ['2026-11-12', '2026-11-10']);
  assert.deepEqual(days.map((d) => d.items.length), [1, 2]);
  assert.deepEqual(days.map((d) => d.net), [100, -25]);
});

test('categoryTotals soma só as saídas do mês e ordena da maior para a menor', () => {
  const list = [
    { data: '2026-11-02', tipo: 'Saída', categoria: 'Lazer', valor: 50 },
    { data: '2026-11-03', tipo: 'Saída', categoria: 'Moradia', valor: 900 },
    { data: '2026-11-05', tipo: 'Saída', categoria: 'Lazer', valor: 30 },
    { data: '2026-11-05', tipo: 'Entrada', categoria: 'Salário', valor: 3000 },
    { data: '2026-10-05', tipo: 'Saída', categoria: 'Lazer', valor: 999 },
    { data: '2026-11-06', tipo: 'Saída', valor: 10 },
  ];
  assert.deepEqual(lib.categoryTotals(list, '2026-11'), [
    { categoria: 'Moradia', total: 900 },
    { categoria: 'Lazer', total: 80 },
    { categoria: 'Outros', total: 10 },
  ]);
});

test('subscriptions lista assinaturas ativas pelo lançamento mais recente', () => {
  const list = [
    { data: '2026-11-10', tipo: 'Saída', categoria: 'Assinaturas', descricao: 'Spotify', valor: 21.9, forma: 'Crédito', assinatura: true },
    { data: '2026-12-10', tipo: 'Saída', categoria: 'Assinaturas', descricao: 'Spotify', valor: 23.9, forma: 'Crédito', assinatura: true },
    { data: '2026-12-05', tipo: 'Saída', categoria: 'Assinaturas', descricao: 'Meli+', valor: 17.99, forma: 'Crédito', assinatura: true },
    { data: '2026-12-01', tipo: 'Saída', categoria: 'Lazer', descricao: 'Cinema', valor: 40, forma: 'Pix' },
  ];
  assert.deepEqual(lib.subscriptions(list).map((s) => [s.descricao, s.valor]), [['Spotify', 23.9], ['Meli+', 17.99]]);
  // lançamento mais recente sem a marca encerra a assinatura
  const encerrada = [...list, { data: '2027-01-10', tipo: 'Saída', categoria: 'Assinaturas', descricao: 'Spotify', valor: 23.9, forma: 'Crédito' }];
  assert.deepEqual(lib.subscriptions(encerrada).map((s) => s.descricao), ['Meli+']);
});

test('faturaAlvo: Pix no crédito cai na fatura escolhida, não na da data', () => {
  const config = { cartaoFecha: 5, cartaoVence: 12, cartaoLimite: 5000 };
  const pix = { data: '2026-12-26', tipo: 'Saída', categoria: 'Transferências', descricao: 'Pix no crédito', valor: 500, forma: 'Crédito', faturaAlvo: '2027-02' };
  assert.equal(lib.faturaKey(pix, config), '2027-02');
  const resumo = lib.cardSummary([pix], config, '2026-12-26');
  assert.equal(resumo.invoices.find((i) => i.key === '2027-02').total, 500);
  assert.equal(resumo.invoices.find((i) => i.key === '2027-01').total, 0);
});

test('sem faturaAlvo, a fatura continua sendo a da data (lançamento antigo igual)', () => {
  const config = { cartaoFecha: 5, cartaoVence: 12, cartaoLimite: 5000 };
  const compra = { data: '2026-12-26', tipo: 'Saída', categoria: 'Compras', descricao: 'Loja', valor: 100, forma: 'Crédito' };
  assert.equal(lib.faturaKey(compra, config), '2027-01');
  const resumo = lib.cardSummary([compra], config, '2026-12-26');
  assert.equal(resumo.invoices.find((i) => i.key === '2027-01').total, 100);
  // valor inválido é ignorado, volta para a fatura da data
  assert.equal(lib.faturaKey({ ...compra, faturaAlvo: 'fevereiro' }, config), '2027-01');
});

test('fatura futura aparece como próxima, sem entrar no a pagar', () => {
  const config = { cartaoFecha: 5, cartaoVence: 12, cartaoLimite: 5000 };
  const pix = { data: '2026-12-26', tipo: 'Saída', categoria: 'Transferência própria', descricao: 'Pix no crédito', valor: 800, forma: 'Crédito', faturaAlvo: '2027-02' };
  const pizza = { data: '2026-12-28', tipo: 'Saída', categoria: 'Alimentação', descricao: 'Pizza', valor: 90, forma: 'Crédito', faturaAlvo: '2027-02' };
  const resumo = lib.cardSummary([pix, pizza], config, '2026-12-28');
  // os dois lançamentos somam na fatura de fevereiro, visível como próxima
  assert.equal(resumo.proximas.length, 1);
  assert.equal(resumo.proximas[0].key, '2027-02');
  assert.equal(resumo.proximas[0].total, 890);
  assert.equal(resumo.proximas[0].status, 'proxima');
  // fevereiro ainda não é pra pagar agora, e a fatura atual continua sendo a aberta
  assert.deepEqual(resumo.pendentes, []);
  assert.equal(resumo.aPagar, 0);
  assert.equal(resumo.aberta.key, '2027-01');
  assert.equal(resumo.aberta.status, 'aberta');
  // sem cartão configurado, a futura também não vira "fechada" a pagar
  const semConfig = lib.cardSummary([pix, pizza], {}, '2026-12-28');
  assert.equal(semConfig.proximas[0].key, '2027-02');
  assert.equal(semConfig.aPagar, 0);
});

test('neutro no crédito com faturaAlvo conta na fatura, mas fora dos gastos', () => {
  const config = { cartaoFecha: 5, cartaoVence: 12, cartaoLimite: 5000 };
  const pix = { data: '2026-12-26', tipo: 'Saída', categoria: 'Transferência própria', descricao: 'Pix pra outra conta', valor: 800, forma: 'Crédito', faturaAlvo: '2027-02' };
  const resumo = lib.cardSummary([pix], config, '2026-12-26');
  assert.equal(resumo.invoices.find((i) => i.key === '2027-02').total, 800);
  assert.equal(lib.monthSummary([pix], '2026-12').saidas, 0);
  assert.deepEqual(lib.categoryTotals([pix], '2026-12'), []);
  assert.equal(lib.monthlyTotals([pix], '2026-12', 1)[0].saidas, 0);
});
