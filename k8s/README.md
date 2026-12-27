# Kubernetes local (k3d)

Ambiente "como produção": k3s em Docker (1 server, 2 agents), Traefik com Gateway API,
Postgres (CloudNativePG), RabbitMQ (Cluster Operator) e registry local.
O devcontainer continua sendo o lugar de programar.

## 1. Pré-requisitos (uma vez)

```bash
docker info | grep 'Cgroup Version'   # precisa ser 2
sudo ss -ltn | grep -E ':(80|443|5111|5673|15432)\s'   # não deve listar nada

# k3d
curl -s https://raw.githubusercontent.com/k3d-io/k3d/main/install.sh | TAG=v5.9.0 bash

# kubectl
curl -LO https://dl.k8s.io/release/v1.37.2/bin/linux/amd64/kubectl
sudo install -m 0755 kubectl /usr/local/bin/kubectl && rm kubectl

# make
sudo apt install -y make
```

Rode os comandos abaixo no terminal da sua máquina, na raiz do projeto (não no devcontainer).

## 2. Subir

```bash
make up
```

Cria o cluster, instala os operators, sobe banco e fila, faz o build, o push,
roda a migration e o deploy. Se um passo falhar por tempo, rode de novo.

## 3. Acessar (sem port-forward)

| O quê | Endereço |
|---|---|
| API | http://payhub.localhost |
| RabbitMQ (painel) | http://rabbitmq.localhost |
| Postgres | localhost:15432 |
| RabbitMQ (AMQP) | localhost:5673 |

`make creds` mostra usuários e senhas. Eles são gerados pelos operators, então
não há arquivo de secret para manter. Swagger/Scalar ficam desligados (`NODE_ENV=production`).

## 4. Dia a dia

| Comando | Faz |
|---|---|
| `make deploy` | build, push, migration e rollout |
| `make status` / `make logs` | pods e logs |
| `make stop` / `make start` | pausa e retoma sem perder dados |
| `make down` | apaga tudo, inclusive os dados |

## 5. Testes de resiliência

```bash
# Probes
curl -i http://payhub.localhost/health/ready

# Queda de um pod: a outra réplica deve continuar respondendo
kubectl -n payhub delete "$(kubectl -n payhub get pod -l app.kubernetes.io/name=payhub -o name | head -1)" --wait=false
kubectl -n payhub get pods -w

# Rollout sem indisponibilidade: rode num terminal e `make deploy` em outro
while true; do curl -s -o /dev/null -w '%{http_code}\n' http://payhub.localhost/health/ready; sleep 0.5; done

# RabbitMQ fora: os pedidos ficam no outbox e saem quando ele voltar
kubectl -n payhub exec payhub-rabbitmq-server-0 -c rabbitmq -- rabbitmqctl stop_app
kubectl -n payhub exec payhub-rabbitmq-server-0 -c rabbitmq -- rabbitmqctl start_app

# Postgres fora: /health/ready passa a falhar, sem reiniciar os pods
kubectl -n payhub annotate cluster.postgresql.cnpg.io payhub-db cnpg.io/hibernation=on --overwrite
kubectl -n payhub annotate cluster.postgresql.cnpg.io payhub-db cnpg.io/hibernation=off --overwrite
```

### Rollout sob carga (graceful shutdown)

```bash
# Terminal 1: 20 requests em paralelo, mostrando só o que não for 200
while true; do
  seq 20 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' http://payhub.localhost/health/ready
done | grep --line-buffered -v '^200$'

# Terminal 2: acompanhe o encerramento dos pods antigos
make logs

# Terminal 3
make deploy
```

Esperado: nada no terminal 1, `SIGTERM recebido` nos logs e nenhum `forçando a saída`.

## 6. Limites deste ambiente

- Um pod novo não sobe com o RabbitMQ fora: a conexão é exigida no boot, e o
  Kubernetes reinicia o pod até o broker voltar.
- O outbox é "pelo menos uma vez". Se a publicação demorar mais que o prazo de
  reserva (30s), o evento pode sair duplicado, e o consumidor precisa ignorar.
- Os 3 nós são containers na mesma máquina: não testa falha de hardware nem de zona.
- Só HTTP. TLS, observabilidade e teste de carga ficaram para depois.

## 7. Outra API no mesmo cluster

Copie `k8s/payhub/` para o outro projeto, troque nomes, namespace e hostname
(`outra.localhost`). Para expor outro banco ou fila na sua máquina:
`k3d cluster edit local --port-add 127.0.0.1:15433:30433@loadbalancer`.

## Se algo der errado

- `make status` e `kubectl -n payhub describe pod <nome>` mostram o motivo.
- Migration: `kubectl -n payhub logs job/payhub-migrate`.
- Nós reiniciando com "too many open files":
  `sudo sysctl fs.inotify.max_user_instances=512`.
