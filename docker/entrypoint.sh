#!/bin/sh
# 在项目目录里运行：第一次启动时建项目、装依赖，之后每次直接启动。
set -eu

# 一个卷同时只给一个容器用。占着的进程一没，系统就放开这把锁，被强杀时也一样；所以占到了它，卷里留着的实例锁与装插件时的目录锁就都是
# 残留（Aalis 从这两种锁里看不出另一个容器还在不在，会一直当它活着：起不来，装不了插件）
exec 9>.container.lock
flock -n 9 || {
  echo 'Another container is using this volume.' >&2
  exit 1
}
rm -f data/run/instance.*.lock .aalis-package-manager.lock*

if [ ! -e package.json ]; then
  # 建完才搬进来，package.json 最后搬：有它就是建完了，建到一半停下的下次重建。已经在的不动，如放回来的 data
  rm -rf .new
  mkdir .new
  # AALIS_CREATE_ARGS 按空格拆开，原样接在脚手架的参数后面
  # shellcheck disable=SC2086
  (cd .new && npm create --yes aalis@latest -- aalis-bot --yes --no-install --webui-host 0.0.0.0 ${AALIS_CREATE_ARGS:-})
  for path in .new/aalis-bot/.[!.]* .new/aalis-bot/*; do
    name=${path##*/}
    [ "$name" = package.json ] || [ -e "$name" ] || mv "$path" .
  done
  mv .new/aalis-bot/package.json .
  rm -rf .new
fi

# npm 装完才写这个文件。没有它的是装到一半停下的：npm 会把解了一半的包当成装好了，所以清掉重装
if [ ! -e node_modules/.package-lock.json ]; then
  rm -rf node_modules
  npm install --no-audit --no-fund
fi

node index.mjs --service &
app=$!
# 停容器时把信号转给 Aalis，等它收完尾
stopping=
trap 'stopping=1; kill -TERM "$app"' TERM INT
code=0
wait "$app" || code=$?
while [ -n "$stopping" ] && kill -0 "$app" 2>/dev/null; do
  code=0
  wait "$app" || code=$?
done

if [ -z "$stopping" ] && [ "$code" = 0 ]; then
  # /shutdown：容器一退 Docker 就把它拉起来，所以留着
  echo 'Aalis has been shut down. To start it again: docker compose restart'
  exec sleep infinity
fi
exit "$code"
