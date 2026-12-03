"""Testes de tela do app (Playwright + Chromium): abrem o site servido localmente, com dados de exemplo
fictícios e sem internet (a consulta do CDI ao Banco Central é bloqueada para o resultado não variar)."""
from __future__ import annotations

import functools
import http.server
import json
import os
import threading
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect, sync_playwright

RAIZ = Path(__file__).resolve().parents[2]
CHAVE = "meu-financeiro-v1"


@pytest.fixture(scope="session")
def site():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(RAIZ))
    handler.log_message = lambda *args: None
    servidor = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=servidor.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{servidor.server_address[1]}"
    servidor.shutdown()


@pytest.fixture(scope="session")
def navegador():
    with sync_playwright() as p:
        # No CI usa o Chromium do Playwright; numa máquina sem ele, PW_CHANNEL=msedge ou chrome usa o navegador instalado.
        browser = p.chromium.launch(channel=os.getenv("PW_CHANNEL") or None)
        yield browser
        browser.close()


@pytest.fixture()
def page(navegador):
    contexto = navegador.new_context(locale="pt-BR", timezone_id="America/Sao_Paulo", service_workers="block")
    pagina = contexto.new_page()
    yield pagina
    contexto.close()


@pytest.fixture()
def app(site, page: Page):
    erros: list[str] = []
    page.on("pageerror", lambda e: erros.append(str(e)))
    page.route("https://api.bcb.gov.br/**", lambda rota: rota.abort())
    page.goto(f"{site}/index.html?demo")
    expect(page.locator("#demoBanner")).to_be_visible()
    yield page
    assert erros == [], f"erros de JavaScript na página: {erros}"


def estado(page: Page) -> dict:
    return json.loads(page.evaluate(f"localStorage.getItem('{CHAVE}')"))


def test_demo_mostra_conta_cartao_vr_e_cofres(app: Page):
    expect(app.locator("#cSaldo")).not_to_have_text("R$ 0,00")
    expect(app.locator("#vrCard")).to_be_visible()
    expect(app.locator("#bList")).to_contain_text("Refeição")
    expect(app.locator("#iList [data-cofre]")).to_have_count(2)
    contas = {c["tipo"] for c in estado(app)["config"]["contas"]}
    assert contas == {"conta", "cartao", "beneficio", "dinheiro"}


def test_categoria_cartao_nao_aparece_no_formulario(app: Page):
    app.click("#btnOpenForm")
    opcoes = app.locator("#categoria option").all_inner_texts()
    assert "Cartão" not in opcoes and "Fatura paga" in opcoes


def test_compra_parcelada_e_editar_uma_parcela_muda_as_outras(app: Page):
    app.click("#btnOpenForm")
    app.fill("#valor", "300")
    app.fill("#desc", "Fone novo")
    app.select_option("#categoria", "Compras")
    app.select_option("#forma", "Crédito")
    app.select_option("#parcelasSel", "3")
    expect(app.locator("#parcelasHint")).to_contain_text("3× de R$")
    app.click("#btnSubmit")
    parcelas = [t for t in estado(app)["transactions"] if t["descricao"].startswith("Fone novo")]
    assert sorted(t["descricao"] for t in parcelas) == ["Fone novo 1/3", "Fone novo 2/3", "Fone novo 3/3"]
    assert sum(t["valor"] for t in parcelas) == 300

    # edita a primeira parcela (lançamentos do mês) e aceita levar a mudança para as outras
    app.click('.navBtn[data-tab="lanc"]')
    app.locator("#list .tx", has_text="Fone novo 1/3").click()
    app.select_option("#categoria", "Lazer")
    app.once("dialog", lambda d: d.accept())
    app.click("#btnSubmit")
    parcelas = [t for t in estado(app)["transactions"] if t["descricao"].startswith("Fone novo")]
    assert {t["categoria"] for t in parcelas} == {"Lazer"}


def test_cofre_mostra_estimativa_do_liquido(app: Page):
    app.locator("#iList [data-cofre]").first.click()
    expect(app.locator("#reservaModal")).to_be_visible()
    expect(app.locator("#reservaModalConta")).to_contain_text("Se resgatar hoje (líquido)")
    expect(app.locator("#reservaModalConta")).to_contain_text("IR estimado")


def test_sair_do_exemplo_devolve_a_configuracao_de_antes(app: Page):
    app.click("#btnExitDemo")
    expect(app.locator("#demoBanner")).to_be_hidden()
    dados = estado(app)
    assert not any(str(t["id"]).startswith("demo_") for t in dados["transactions"])
    assert not any(c["tipo"] == "beneficio" for c in dados["config"].get("contas", []))
    assert "demo_cofre2" not in [c["id"] for c in dados["config"]["cofres"]]
