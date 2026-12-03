"""Testes da API: usam um SQLite temporário e não tocam em dados reais."""
import importlib
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

TRANSACTION = {
    "descricao": "Mercado",
    "valor": 120.5,
    "tipo": "Saída",
    "categoria": "Alimentação",
    "forma": "Débito",
    "pago": "Sim",
    "data": "2026-11-10",
}

CONFIG = {
    "salario": 3200, "dias": 22, "vr": 28, "vt": 12, "faculdade": 650, "celular": 180,
    "parcelasRestantes": 8, "cartao": 800, "investAlvo": 300, "metaReserva": 10000, "metaPatrim": 100000,
    "cdiAnual": 14.9, "metas": {"Alimentação": 500},
    "contas": [
        {"id": "conta1", "nome": "Conta", "tipo": "conta", "saldoInicial": 1500, "saldoData": "2026-11-01"},
        {"id": "cartao1", "nome": "Cartão", "tipo": "cartao", "limite": 2000, "fecha": 3, "vence": 10},
        {"id": "vr_ref", "nome": "Refeição", "tipo": "beneficio", "grupo": "VR", "saldoInicial": 300},
    ],
    "cofres": [
        {"id": "cofre1", "nome": "Reserva de emergência", "valor": 2500, "data": "2026-11-01", "cdi": 100, "emergencia": True},
        {"id": "cofre2", "nome": "Patrimônio", "valor": 800, "data": "2026-11-01", "cdi": 110, "patrimonio": True, "isento": True},
    ],
}


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FINANCEIRO_DB", str(tmp_path / "teste.db"))
    import main
    importlib.reload(main)
    with TestClient(main.app) as test_client:  # dispara o lifespan e cria as tabelas
        yield test_client


def test_health(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_cria_lista_atualiza_e_exclui_lancamento(client):
    created = client.post("/api/transactions", json=TRANSACTION)
    assert created.status_code == 201
    transaction_id = created.json()["id"]

    assert [t["descricao"] for t in client.get("/api/transactions").json()] == ["Mercado"]

    updated = client.put(f"/api/transactions/{transaction_id}", json={**TRANSACTION, "valor": 99.9})
    assert updated.status_code == 200 and updated.json()["valor"] == 99.9

    assert client.delete(f"/api/transactions/{transaction_id}").status_code == 204
    assert client.get("/api/transactions").json() == []


def test_filtra_por_mes(client):
    client.post("/api/transactions", json=TRANSACTION)
    client.post("/api/transactions", json={**TRANSACTION, "data": "2026-10-03"})
    novembro = client.get("/api/transactions", params={"month": "2026-11"}).json()
    assert len(novembro) == 1 and novembro[0]["data"] == "2026-11-10"


@pytest.mark.parametrize("campo,valor", [
    ("valor", -1),
    ("tipo", "Transferência"),
    ("pago", "Talvez"),
    ("data", "10/11/2026"),
    ("descricao", ""),
])
def test_rejeita_lancamento_invalido(client, campo, valor):
    response = client.post("/api/transactions", json={**TRANSACTION, campo: valor})
    assert response.status_code == 422


def test_mes_invalido_na_listagem(client):
    assert client.get("/api/transactions", params={"month": "novembro"}).status_code == 422


def test_atualizar_ou_excluir_inexistente_retorna_404(client):
    assert client.put("/api/transactions/999", json=TRANSACTION).status_code == 404
    assert client.delete("/api/transactions/999").status_code == 404


def test_config_vazia_salva_e_atualiza(client):
    assert client.get("/api/config").json() == {}
    assert client.put("/api/config", json=CONFIG).status_code == 200
    salvo = client.get("/api/config").json()
    assert salvo["salario"] == 3200
    assert [c["tipo"] for c in salvo["contas"]] == ["conta", "cartao", "beneficio"]
    assert [c["nome"] for c in salvo["cofres"]] == ["Reserva de emergência", "Patrimônio"]
    assert salvo["cofres"][1]["isento"] is True
    client.put("/api/config", json={**CONFIG, "salario": 3500})
    assert client.get("/api/config").json()["salario"] == 3500


def test_config_parcial_usa_zero_e_ignora_campos_antigos(client):
    # o app manda só o que tem; campos de versões antigas (lazer, reservaAtual) não quebram
    resposta = client.put("/api/config", json={"salario": 2000, "lazer": 400, "reservaAtual": 10})
    assert resposta.status_code == 200
    salvo = client.get("/api/config").json()
    assert salvo["salario"] == 2000 and salvo["cartao"] == 0 and salvo["cofres"] == []
    assert "lazer" not in salvo and "reservaAtual" not in salvo


@pytest.mark.parametrize("mudanca", [
    {"salario": -1},
    {"metas": {"Lazer": -5}},
    {"contas": [{"id": "x", "nome": "X", "tipo": "poupanca"}]},
    {"contas": [{"id": "x", "nome": "A", "tipo": "conta"}, {"id": "x", "nome": "B", "tipo": "conta"}]},
    {"cofres": [{"id": "a", "nome": "A", "emergencia": True}, {"id": "b", "nome": "B", "emergencia": True}]},
    {"cofres": [{"id": "a", "nome": "A", "valor": -10}]},
])
def test_rejeita_config_invalida(client, mudanca):
    assert client.put("/api/config", json={**CONFIG, **mudanca}).status_code == 422


def test_lancamento_guarda_conta_cofre_e_parcela(client):
    parcela = {**TRANSACTION, "forma": "Crédito", "descricao": "Tênis 1/3", "conta": "cartao1", "parcelaDe": "p_1"}
    criado = client.post("/api/transactions", json=parcela).json()
    assert criado["parcelaDe"] == "p_1" and "cofre" not in criado
    client.post("/api/transactions", json={**TRANSACTION, "categoria": "Reserva", "cofre": "cofre1"})
    lista = client.get("/api/transactions").json()
    assert {t.get("cofre") for t in lista} == {None, "cofre1"}
    assert all("cofre" not in t for t in lista if t["categoria"] != "Reserva")


def test_resumo_do_mes(client):
    client.post("/api/transactions", json={**TRANSACTION, "descricao": "Salário", "valor": 3000, "tipo": "Entrada", "categoria": "Salário"})
    client.post("/api/transactions", json=TRANSACTION)
    client.post("/api/transactions", json={**TRANSACTION, "descricao": "Cinema", "valor": 40, "categoria": "Lazer", "forma": "Crédito"})
    # não são gasto nem ganho: pagar a fatura e guardar no cofre
    client.post("/api/transactions", json={**TRANSACTION, "descricao": "Pagamento fatura", "valor": 700, "categoria": "Fatura paga"})
    client.post("/api/transactions", json={**TRANSACTION, "descricao": "Guardar", "valor": 200, "categoria": "Reserva", "cofre": "cofre1"})
    resumo = client.get("/api/summary", params={"month": "2026-11"}).json()
    assert resumo["entradas"] == 3000
    assert resumo["saidas"] == 160.5
    assert resumo["saldo"] == 2839.5
    assert resumo["noCredito"] == 40
    assert list(resumo["saidasPorCategoria"]) == ["Alimentação", "Lazer"]
    assert resumo["neutros"] == {"Fatura paga": 700, "Reserva": 200}


def test_resumo_exige_mes_valido(client):
    assert client.get("/api/summary").status_code == 422
    assert client.get("/api/summary", params={"month": "nov"}).status_code == 422


@pytest.mark.parametrize("dias,ir,iof,liquido", [
    (200, 20.0, 0.0, 80.0),   # 181 a 360 dias: 20%
    (800, 15.0, 0.0, 85.0),   # mais de 720 dias: 15%
    (10, 7.65, 66.0, 26.35),  # 10 dias: IOF de 66% e 22,5% de IR sobre o resto
])
def test_rendimento_liquido(client, dias, ir, iof, liquido):
    r = client.get("/api/rendimento-liquido", params={"rendimento": 100, "dias": dias}).json()
    assert (r["ir"], r["iof"], r["liquido"]) == (ir, iof, liquido)


def test_rendimento_liquido_isento_e_validacao(client):
    r = client.get("/api/rendimento-liquido", params={"rendimento": 100, "dias": 10, "isento": True}).json()
    assert r == {"iof": 0.0, "ir": 0.0, "aliquota": 0.0, "liquido": 100.0}
    assert client.get("/api/rendimento-liquido", params={"rendimento": -1, "dias": 10}).status_code == 422


def test_banco_antigo_ganha_as_colunas_novas(tmp_path, monkeypatch):
    import sqlite3
    banco = tmp_path / "antigo.db"
    with closing(sqlite3.connect(banco)) as con:
        con.execute("CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, descricao TEXT NOT NULL, valor REAL NOT NULL, "
                    "tipo TEXT NOT NULL, categoria TEXT NOT NULL, forma TEXT NOT NULL, pago TEXT NOT NULL, data TEXT NOT NULL)")
        con.execute("INSERT INTO transactions (descricao, valor, tipo, categoria, forma, pago, data) "
                    "VALUES ('Velho', 10, 'Saída', 'Outros', 'Pix', 'Sim', '2026-01-02')")
        con.commit()
    monkeypatch.setenv("FINANCEIRO_DB", str(banco))
    import main
    importlib.reload(main)
    with TestClient(main.app) as c:
        assert [t["descricao"] for t in c.get("/api/transactions").json()] == ["Velho"]
        assert c.post("/api/transactions", json={**TRANSACTION, "cofre": "cofre1", "categoria": "Reserva"}).status_code == 201
