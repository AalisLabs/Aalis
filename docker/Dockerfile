# 只带 Node 与系统工具，不带 Aalis：项目在第一次启动时由脚手架建进卷里，之后的升级、装插件都在项目里做。
FROM node:24-bookworm-slim

# bubblewrap：Linux 上的命令沙箱靠它；curl、git、ripgrep 与 python3 是她跑命令时常用的；tini 收孤儿进程、转发停止信号
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl git python3 ripgrep tini \
  && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/aalis-entrypoint

# 项目目录属于 node 用户，新建的命名卷照它的属主来
RUN chmod 755 /usr/local/bin/aalis-entrypoint && install -d -o node -g node /srv/aalis-bot
USER node
WORKDIR /srv/aalis-bot
VOLUME /srv/aalis-bot
EXPOSE 3000

ENTRYPOINT ["tini", "--", "aalis-entrypoint"]
