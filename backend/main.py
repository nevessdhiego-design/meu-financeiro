from __future__ import annotations

import os
import sqlite3
import json
from contextlib import asynccontextmanager, closing
from datetime import date
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, model_validator

BASE_DIR = Path(__file__).resolve().parent


def database_path() -> Path:
    """Caminho do SQLite; lido a cada uso para permitir trocar via FINANCEIRO_DB (ex.: nos testes)."""
    return Path(os.getenv("FINANCEIRO_DB", BASE_DIR / "financeiro.db"))


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_database()
    yield


app = FastAPI(title="Meu Financeiro API", version="0.3.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:5500,http://127.0.0.1:5500").split(","),
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Content-Type", "Authorization"],
)


# Categorias que não são ganho nem gasto (mesma lista de NEUTRAL_CATEGORIES em js/lib.js): pagar a fatura,
# mover dinheiro entre contas próprias e guardar ou resgatar de um cofre.
NEUTRAL_CATEGORIES = ("Fatura paga", "Transferência própria", "Resgate", "Reserva", "Investimentos")


def opcional():
    """Id opcional (conta, cofre, compra parcelada)."""
    return Field(default=None, min_length=1, max_length=60)


class Transaction(BaseModel):
    descricao: str = Field(min_length=1, max_length=160)
    valor: float = Field(ge=0)
    tipo: Literal["Entrada", "Saída"]
    categoria: str = Field(min_length=1, max_length=80)
    forma: str = Field(min_length=1, max_length=40)
    pago: Literal["Sim", "Não"]
    data: date
    conta: str | None = opcional()  # conta, cartão ou saldo do benefício (id de Config.contas)
    cofre: str | None = opcional()  # para Reserva, Investimentos e Resgate (id de Config.cofres)
    parcelaDe: str | None = opcional()  # parcelas da mesma compra no crédito


class Conta(BaseModel):
    """Conta corrente, cartão de crédito ou saldo de um cartão benefício (VR: Refeição, Alimentação...)."""
    id: str = Field(min_length=1, max_length=60)
    nome: str = Field(min_length=1, max_length=60)
    tipo: Literal["conta", "cartao", "beneficio"]
    grupo: str | None = Field(default=None, max_length=40)  # ex.: "VR" junta os saldos do mesmo cartão benefício
    saldoInicial: float = 0  # saldo de agora (conta e benefício); pode ser negativo
    saldoData: date | None = None
    limite: float = Field(default=0, ge=0)  # cartão
    fecha: int = Field(default=0, ge=0, le=31)
    vence: int = Field(default=0, ge=0, le=31)


class Cofre(BaseModel):
    """Cofrinho que rende um % do CDI; um deles é a reserva de emergência."""
    id: str = Field(min_length=1, max_length=60)
    nome: str = Field(min_length=1, max_length=60)
    valor: float = Field(default=0, ge=0)  # valor de agora; o que for lançado depois soma
    data: date | None = None
    cdi: float = Field(default=100, ge=0, le=300)
    emergencia: bool = False
    patrimonio: bool = False
    isento: bool = False  # LCI, LCA, poupança: sem IR


class Config(BaseModel):
    salario: float = Field(default=0, ge=0)
    dias: float = Field(default=0, ge=0)
    vr: float = Field(default=0, ge=0)
    vt: float = Field(default=0, ge=0)
    faculdade: float = Field(default=0, ge=0)
    celular: float = Field(default=0, ge=0)
    parcelasRestantes: float = Field(default=0, ge=0)
    cartao: float = Field(default=0, ge=0)  # teto das compras no crédito
    investAlvo: float = Field(default=0, ge=0)
    metaReserva: float = Field(default=0, ge=0)
    metaPatrim: float = Field(default=0, ge=0)
    cdiAnual: float = Field(default=0, ge=0, le=100)
    metas: dict[str, float] = Field(default_factory=dict)
    contas: list[Conta] = Field(default_factory=list, max_length=30)
    cofres: list[Cofre] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def regras(self) -> "Config":
        if any(v < 0 for v in self.metas.values()):
            raise ValueError("meta por categoria não pode ser negativa")
        for nome, itens in (("contas", self.contas), ("cofres", self.cofres)):
            ids = [i.id for i in itens]
            if len(ids) != len(set(ids)):
                raise ValueError(f"ids repetidos em {nome}")
        if sum(c.emergencia for c in self.cofres) > 1:
            raise ValueError("só um cofre pode ser a reserva de emergência")
        if sum(c.patrimonio for c in self.cofres) > 1:
            raise ValueError("só um cofre pode ser o do patrimônio")
        return self


# IR regressivo da renda fixa e IOF dos primeiros 29 dias (mesma regra de rendimentoLiquido em js/lib.js).
IOF_TABELA = (96, 93, 90, 86, 83, 80, 76, 73, 70, 66, 63, 60, 56, 53, 50, 46, 43, 40, 36, 33, 30, 26, 23, 20, 16, 13, 10, 6, 3)


def aliquota_ir(dias: int) -> float:
    return 0.225 if dias <= 180 else 0.2 if dias <= 360 else 0.175 if dias <= 720 else 0.15


def rendimento_liquido(rendimento: float, dias: int, isento: bool = False) -> dict[str, float]:
    ganho = max(rendimento, 0.0)
    if isento or not ganho:
        return {"iof": 0.0, "ir": 0.0, "aliquota": 0.0, "liquido": round(ganho, 2)}
    iof = ganho * IOF_TABELA[max(dias, 1) - 1] / 100 if dias < 30 else 0.0
    aliquota = aliquota_ir(dias)
    ir = (ganho - iof) * aliquota
    return {"iof": round(iof, 2), "ir": round(ir, 2), "aliquota": aliquota, "liquido": round(ganho - iof - ir, 2)}


CAMPOS = ("descricao", "valor", "tipo", "categoria", "forma", "pago", "data", "conta", "cofre", "parcelaDe")
OPCIONAIS = ("conta", "cofre", "parcelaDe")


def valores(transaction: Transaction) -> tuple:
    dados = transaction.model_dump(mode="json")
    return tuple(dados[c] for c in CAMPOS)


def linha(row: sqlite3.Row) -> dict:
    """Lançamento como o app usa: sem os campos opcionais vazios."""
    return {k: row[k] for k in row.keys() if not (k in OPCIONAIS and row[k] is None)}


def connect() -> sqlite3.Connection:
    connection = sqlite3.connect(database_path())
    connection.row_factory = sqlite3.Row
    return connection


def init_database() -> None:
    with closing(connect()) as connection:
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                descricao TEXT NOT NULL,
                valor REAL NOT NULL CHECK(valor >= 0),
                tipo TEXT NOT NULL CHECK(tipo IN ('Entrada', 'Saída')),
                categoria TEXT NOT NULL,
                forma TEXT NOT NULL,
                pago TEXT NOT NULL CHECK(pago IN ('Sim', 'Não')),
                data TEXT NOT NULL,
                conta TEXT,
                cofre TEXT,
                parcelaDe TEXT
            );
            CREATE TABLE IF NOT EXISTS config (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(data);
            CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(categoria);
            """
        )
        # banco criado por uma versão antiga: acrescenta as colunas que faltam, sem perder nada
        existentes = {row["name"] for row in connection.execute("PRAGMA table_info(transactions)")}
        for coluna in OPCIONAIS:
            if coluna not in existentes:
                connection.execute(f"ALTER TABLE transactions ADD COLUMN {coluna} TEXT")
        connection.commit()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "meu-financeiro-api"}


@app.get("/api/transactions")
def list_transactions(month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$")) -> list[dict]:
    query = f"SELECT id, {', '.join(CAMPOS)} FROM transactions"
    params: tuple[str, ...] = ()
    if month:
        query += " WHERE data LIKE ?"
        params = (f"{month}%",)
    query += " ORDER BY data DESC, id DESC"
    with closing(connect()) as connection:
        return [linha(row) for row in connection.execute(query, params).fetchall()]


@app.post("/api/transactions", status_code=201)
def create_transaction(transaction: Transaction) -> dict:
    with closing(connect()) as connection:
        cursor = connection.execute(
            f"INSERT INTO transactions ({', '.join(CAMPOS)}) VALUES ({', '.join('?' for _ in CAMPOS)})",
            valores(transaction),
        )
        connection.commit()
        return {"id": cursor.lastrowid, **transaction.model_dump(mode="json", exclude_none=True)}


@app.put("/api/transactions/{transaction_id}")
def update_transaction(transaction_id: int, transaction: Transaction) -> dict:
    with closing(connect()) as connection:
        cursor = connection.execute(
            f"UPDATE transactions SET {', '.join(c + '=?' for c in CAMPOS)} WHERE id=?",
            (*valores(transaction), transaction_id),
        )
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Lançamento não encontrado")
        connection.commit()
        return {"id": transaction_id, **transaction.model_dump(mode="json", exclude_none=True)}


@app.delete("/api/transactions/{transaction_id}", status_code=204)
def delete_transaction(transaction_id: int) -> None:
    with closing(connect()) as connection:
        cursor = connection.execute("DELETE FROM transactions WHERE id=?", (transaction_id,))
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Lançamento não encontrado")
        connection.commit()


@app.get("/api/config")
def get_config() -> dict:
    with closing(connect()) as connection:
        row = connection.execute("SELECT payload FROM config WHERE id = 1").fetchone()
    return json.loads(row["payload"]) if row else {}


@app.put("/api/config")
def put_config(config: Config) -> dict:
    with closing(connect()) as connection:
        connection.execute(
            "INSERT INTO config (id, payload) VALUES (1, ?) "
            "ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
            (config.model_dump_json(),),
        )
        connection.commit()
    return config.model_dump(mode="json")


@app.get("/api/summary")
def summary(month: str = Query(pattern=r"^\d{4}-\d{2}$")) -> dict:
    """Totais do mês com a mesma regra do app: fatura paga, transferência própria e dinheiro guardado
    ou resgatado de cofre não contam como ganho nem gasto (aparecem à parte em "neutros")."""
    with closing(connect()) as connection:
        rows = connection.execute(
            "SELECT tipo, categoria, forma, SUM(valor) AS total FROM transactions "
            "WHERE data LIKE ? GROUP BY tipo, categoria, forma",
            (f"{month}%",),
        ).fetchall()
    contam = [r for r in rows if r["categoria"] not in NEUTRAL_CATEGORIES]
    entradas = sum(r["total"] for r in contam if r["tipo"] == "Entrada")
    saidas = sum(r["total"] for r in contam if r["tipo"] == "Saída")
    no_credito = sum(r["total"] for r in contam if r["tipo"] == "Saída" and r["forma"] == "Crédito")
    por_categoria: dict[str, float] = {}
    for r in contam:
        if r["tipo"] == "Saída":
            por_categoria[r["categoria"]] = por_categoria.get(r["categoria"], 0) + r["total"]
    neutros: dict[str, float] = {}
    for r in rows:
        if r["categoria"] in NEUTRAL_CATEGORIES:
            neutros[r["categoria"]] = neutros.get(r["categoria"], 0) + r["total"]
    return {
        "month": month,
        "entradas": round(entradas, 2),
        "saidas": round(saidas, 2),
        "saldo": round(entradas - saidas, 2),
        "noCredito": round(no_credito, 2),
        "saidasPorCategoria": {k: round(v, 2) for k, v in sorted(por_categoria.items(), key=lambda kv: -kv[1])},
        "neutros": {k: round(v, 2) for k, v in sorted(neutros.items())},
    }


@app.get("/api/rendimento-liquido")
def get_rendimento_liquido(
    rendimento: float = Query(ge=0),
    dias: int = Query(ge=0, le=36500),
    isento: bool = False,
) -> dict[str, float]:
    """Quanto sobra do rendimento de um cofre se resgatar hoje (IR regressivo e IOF)."""
    return rendimento_liquido(rendimento, dias, isento)
