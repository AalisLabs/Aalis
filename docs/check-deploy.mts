// npm run deploy 之前自动跑（predeploy）：部署上去的要是 GitHub 上发布分支的头，站里写的提交与源码链接才点得开、对得上
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** rc 从 dev 发，正式版从 main 发 */
const BRANCHES = ['dev', 'main']

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf-8' }).trim()

function refusal(): string | undefined {
  const root = git('rev-parse', '--show-toplevel')
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  if (!BRANCHES.includes(branch)) return `现在在 ${branch}，文档站只从 ${BRANCHES.join('、')} 部署`
  if (git('-C', root, 'status', '--porcelain')) return '有没提交的改动'
  const { repository } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
  const [pushed] = git('ls-remote', repository.url.replace(/^git\+/, ''), `refs/heads/${branch}`).split('\t')
  if (pushed !== git('rev-parse', 'HEAD')) return `本地的 ${branch} 与 GitHub 上的不是同一个提交`
}

const reason = refusal()
if (reason) {
  console.error(`不部署：${reason}`)
  process.exitCode = 1
}
