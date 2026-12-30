IMAGE ?= hyperjet-demo
PORT ?= 10000
VPN_PROFILE ?= direct
DOCKER_ENV ?= -e VPN_PROFILE=$(VPN_PROFILE)

.PHONY: build run stop clean

build:
	docker build -f Northflank.Dockerfile -t $(IMAGE) .

run:
	docker run --rm --name $(IMAGE) -p $(PORT):$(PORT) -e PORT=$(PORT) $(DOCKER_ENV) $(IMAGE)

stop:
	-docker stop $(IMAGE)

clean:
	-docker rm -f $(IMAGE)
	-docker rmi $(IMAGE)
