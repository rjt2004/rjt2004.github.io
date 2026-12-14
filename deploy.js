#!/usr/bin/env node
'use strict'

/*
 * 跨平台部署脚本（macOS / Windows 共用同一份逻辑）
 * 步骤：拉取远端最新 -> 优化图片与封面 -> clean/generate -> 提交推送源码到 main -> 发布 public 到 gh-pages
 * 用法：
 *   node deploy.js
 *   node deploy.js "new post"
 *   DEPLOY_MESSAGE="new post" DEPLOY_REMOTE=origin DEPLOY_BRANCH=gh-pages node deploy.js
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = __dirname
const PUBLIC_DIR = path.join(ROOT, 'public')

const pad = (n) => String(n).padStart(2, '0')
const timestamp = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const argv = process.argv.slice(2)
const MESSAGE = process.env.DEPLOY_MESSAGE || argv[0] || `update blog ${timestamp()}`
const REMOTE = process.env.DEPLOY_REMOTE || argv[1] || 'origin'
const PAGES_BRANCH = process.env.DEPLOY_BRANCH || argv[2] || 'gh-pages'

function runShell(cmd, cwd = ROOT) {
  console.log(`\n==> ${cmd}`)
  const r = spawnSync(cmd, { shell: true, stdio: 'inherit', cwd })
  if (r.status !== 0) throw new Error(`命令失败 (exit ${r.status}): ${cmd}`)
}

function git(args, cwd = ROOT) {
  console.log(`\n==> git ${args.join(' ')}`)
  const r = spawnSync('git', args, { stdio: 'inherit', cwd })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败 (exit ${r.status})`)
}

function gitCapture(args, cwd = ROOT) {
  const r = spawnSync('git', args, { encoding: 'utf8', cwd })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败 (exit ${r.status})`)
  return (r.stdout || '').trim()
}

function gitProbe(args, cwd = ROOT) {
  return spawnSync('git', args, { stdio: 'ignore', cwd }).status === 0
}

function clearDirExceptGit(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (name === '.git') continue
    fs.rmSync(path.join(dir, name), { recursive: true, force: true })
  }
}

try {
  console.log('\n==> [1/5] 同步远端最新源码（避免与另一台设备冲突）')

  // public/ 全是构建产物，第 [3/5] 步会 hexo clean + generate 整体重建。
  // 本地残留的构建改动只会阻塞 pull 或与远端冲突，直接丢弃。
  if (gitCapture(['status', '--porcelain', '--', 'public'])) {
    console.log('检测到 public/ 的构建产物改动，已丢弃（随后会重新生成）')
    git(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'public'])
  }

  // 源码改动改用命名 stash 暂存，拉取成功后再恢复。
  // 不再使用 git pull --autostash：中断后会留下无法辨认的 autostash 残留。
  const stashMessage = `deploy-autostash ${timestamp()}`
  const needStash = Boolean(gitCapture(['status', '--porcelain']))
  if (needStash) {
    console.log(`检测到未提交的源码改动，暂存为 "${stashMessage}"`)
    git(['stash', 'push', '-u', '-m', stashMessage])
  }

  try {
    git(['pull', '--rebase', REMOTE, 'main'])
  } catch (err) {
    if (needStash) {
      console.error(`\n⚠️  源码改动仍保存在 stash："${stashMessage}"，解决冲突后执行 git stash pop 恢复`)
    }
    throw err
  }

  if (needStash) {
    const popped = spawnSync('git', ['stash', 'pop'], { stdio: 'inherit', cwd: ROOT })
    if (popped.status !== 0) {
      throw new Error(`git stash pop 失败，改动仍在 stash："${stashMessage}"，请手动处理后再执行 git stash pop`)
    }
  }

  console.log('\n==> [2/5] 优化图片与封面')
  runShell('node tools/optimize-images.js')
  runShell('node tools/normalize-covers.js')

  console.log('\n==> [3/5] 清理并生成静态站点')
  runShell('npx hexo clean')
  runShell('npx hexo generate')

  console.log('\n==> [4/5] 提交并推送源码到 main')
  git(['add', '-A'])
  if (gitCapture(['status', '--porcelain'])) {
    git(['commit', '-m', MESSAGE])
  } else {
    console.log('没有源码改动，跳过提交')
  }
  git(['push', REMOTE, 'main'])

  console.log(`\n==> [5/5] 发布 public 到 ${PAGES_BRANCH} 分支`)
  const remoteUrl = gitCapture(['remote', 'get-url', REMOTE])
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blog-pages-'))
  const deployDir = path.join(tmp, 'pages')

  if (!gitProbe(['clone', '--depth', '1', '--branch', PAGES_BRANCH, remoteUrl, deployDir])) {
    fs.rmSync(deployDir, { recursive: true, force: true })
    git(['clone', '--depth', '1', remoteUrl, deployDir])
    git(['checkout', '--orphan', PAGES_BRANCH], deployDir)
  }

  clearDirExceptGit(deployDir)
  fs.cpSync(PUBLIC_DIR, deployDir, { recursive: true })
  fs.writeFileSync(path.join(deployDir, '.nojekyll'), '')

  git(['add', '-A'], deployDir)
  if (gitCapture(['status', '--porcelain'], deployDir)) {
    git(['commit', '-m', 'deploy site'], deployDir)
  } else {
    console.log('没有站点改动，跳过发布')
  }
  git(['push', '-u', 'origin', PAGES_BRANCH], deployDir)

  fs.rmSync(tmp, { recursive: true, force: true })

  console.log('\n完成 ✅  https://rjt2004.github.io/')
} catch (err) {
  console.error(`\n❌ ${err.message}`)
  process.exit(1)
}
