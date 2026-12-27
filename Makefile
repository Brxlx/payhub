CLUSTER  := local
KUBECTL  := kubectl --context k3d-$(CLUSTER)
TAG      := $(shell date +%Y%m%d%H%M%S)
PUSH     := localhost:5111/payhub
PULL     := payhub-registry:5111/payhub
CNPG     := https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.31/releases/cnpg-1.31.0.yaml
RABBITOP := https://github.com/rabbitmq/cluster-operator/releases/download/v2.23.3/cluster-operator.yml

.PHONY: up cluster platform data build deploy status logs creds stop start down

# Sobe tudo do zero
up: cluster platform data deploy

cluster:
	k3d cluster list $(CLUSTER) >/dev/null 2>&1 || k3d cluster create --config k8s/cluster/k3d.yaml

platform:
	$(KUBECTL) apply -f k8s/cluster/traefik.yaml
	$(KUBECTL) apply --server-side -f $(CNPG)
	$(KUBECTL) apply -f $(RABBITOP)
	$(KUBECTL) -n cnpg-system rollout status deploy/cnpg-controller-manager --timeout=300s
	$(KUBECTL) -n rabbitmq-system rollout status deploy/rabbitmq-cluster-operator --timeout=300s
	timeout 300 sh -c 'until $(KUBECTL) -n kube-system get gateway traefik-gateway >/dev/null 2>&1; do sleep 3; done'

data:
	$(KUBECTL) apply -k k8s/payhub/data
	$(KUBECTL) -n payhub wait --for=condition=Ready cluster.postgresql.cnpg.io/payhub-db --timeout=600s
	$(KUBECTL) -n payhub wait --for=condition=AllReplicasReady rabbitmqcluster/payhub-rabbitmq --timeout=600s

build:
	docker build -t $(PUSH):$(TAG) .
	docker push $(PUSH):$(TAG)

# Ordem: imagem nova, migration, rollout. Se a migration falhar, o deploy não acontece.
deploy: build
	$(KUBECTL) -n payhub delete job payhub-migrate --ignore-not-found
	$(KUBECTL) kustomize k8s/payhub/migrate | sed 's#image: payhub:local#image: $(PULL):$(TAG)#' | $(KUBECTL) apply -f -
	$(KUBECTL) -n payhub wait --for=condition=Complete job/payhub-migrate --timeout=200s
	$(KUBECTL) kustomize k8s/payhub/overlays/local | sed 's#image: payhub:local#image: $(PULL):$(TAG)#' | $(KUBECTL) apply -f -
	$(KUBECTL) -n payhub rollout status deploy/payhub --timeout=180s

status:
	$(KUBECTL) -n payhub get pods,svc,httproute,job -o wide

logs:
	$(KUBECTL) -n payhub logs -l app.kubernetes.io/name=payhub -f --prefix --max-log-requests=6

creds:
	@$(KUBECTL) -n payhub get secret payhub-db-app -o go-template='postgres  user={{.data.username | base64decode}} password={{.data.password | base64decode}} db=payhub (localhost:15432){{"\n"}}'
	@$(KUBECTL) -n payhub get secret payhub-rabbitmq-default-user -o go-template='rabbitmq  user={{.data.username | base64decode}} password={{.data.password | base64decode}} (localhost:5673, http://rabbitmq.localhost){{"\n"}}'

stop:
	k3d cluster stop $(CLUSTER)

start:
	k3d cluster start $(CLUSTER)

# Apaga o cluster E os dados
down:
	k3d cluster delete $(CLUSTER)
