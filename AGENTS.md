# fChat Project

## Build Commands
- Dev build (client only, with sourcemap): `node build.mjs --dev`
- Production build (client + relay binary): `node build.mjs`

## Test Commands
- JS tests: `npm test` (node:test, fake-indexeddb)
- Go relay tests: `cd relay && go test -short ./...` (a few Slink upload tests need real network and skip under `-short`)
- Go vet: `cd relay && go vet ./...`

## TODO
- Build docs: user's guide, v2 roadmap
