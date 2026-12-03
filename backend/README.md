# API Python do Meu Financeiro

Backend **opcional** em FastAPI e SQLite, para desenvolvimento local. O app do GitHub Pages continua usando `localStorage` até existir autenticação e hospedagem para esta API.

## Endpoints

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | verificação de saúde |
| GET | `/api/transactions?month=AAAA-MM` | lista lançamentos (filtro de mês opcional) |
| POST | `/api/transactions` | cria lançamento (aceita `conta`, `cofre` e `parcelaDe`, como o app) |
| PUT | `/api/transactions/{id}` | atualiza lançamento |
| DELETE | `/api/transactions/{id}` | exclui lançamento |
| GET / PUT | `/api/config` | lê e grava as configurações: salário, metas, contas (conta, cartão, saldos do VR) e cofres |
| GET | `/api/summary?month=AAAA-MM` | entradas, saídas, saldo, compras no crédito, saídas por categoria e o que não conta como gasto (`neutros`) |
| GET | `/api/rendimento-liquido?rendimento=&dias=&isento=` | quanto sobra do rendimento de um cofre (IR regressivo e IOF) |

Os dados são validados com Pydantic (valor não negativo, tipo `Entrada`/`Saída`, data ISO, tipo de conta, um só cofre de reserva de emergência etc.) e respondem `422` quando inválidos. O resumo segue a mesma regra do app: pagar a fatura, transferir entre contas próprias e guardar ou resgatar de um cofre não contam como gasto nem ganho. Um banco criado por versão antiga ganha as colunas novas ao iniciar, sem perder dados.

## Executar localmente

No PowerShell, dentro de `backend`:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
uvicorn main:app --reload --port 8000
```

Verificação:

```text
http://127.0.0.1:8000/health
http://127.0.0.1:8000/docs
```

Os dados locais ficam em `backend/financeiro.db` e não devem ser enviados ao GitHub (o `.gitignore` já ignora `*.db`). Para usar outro arquivo, defina `FINANCEIRO_DB`; para liberar outras origens no CORS, defina `CORS_ORIGINS` (lista separada por vírgulas).

## Testes

```powershell
pytest
```

Os testes usam um SQLite temporário e cobrem CRUD, filtro por mês, validação, `404`, configurações (contas, VR e cofres), resumo mensal, rendimento líquido e a migração de um banco antigo.

## Próxima etapa antes de produção

A API ainda não tem autenticação. Antes de conectá-la ao frontend ou publicá-la, adicione autenticação por usuário, autorização por registro, HTTPS, variáveis de ambiente, backups e limites de requisição. Para sincronização pessoal, Supabase com Auth e RLS continua sendo uma alternativa mais simples que hospedar esta API.
