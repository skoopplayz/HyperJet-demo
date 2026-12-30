IMAGE ?= hyperjet-demo
PORT ?= 10000

.PHONY: build run stop clean

build:
	docker build -f Render.Dockerfile -t $(IMAGE) .

run:
	docker run --rm --name $(IMAGE) -p $(PORT):$(PORT) -e PORT=$(PORT) $(IMAGE)

stop:
	-docker stop $(IMAGE)

clean:
	-docker rm -f $(IMAGE)
	-docker rmi $(IMAGE)
