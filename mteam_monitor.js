#!/usr/bin/env node
/**
 * M-Team 综合监控器
 * 1. 发现新的高价值 FREE 种子（做种少 + 有下载需求）
 * 2. 监控下载中 FREE 种子的到期时间，到期前25分钟停止
 * 3. 每20分钟运行一次
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const http = require('http');
const logger = require('./mteam_logger');
const movieCache = require('./mteam_movie_info');

// qBittorrent cookie 缓存
let qbCookie = null;

// 禁用代理的 HTTP 请求函数（用于本地 qBittorrent API）
async function fetchNoProxy(url, options = {}) {
  // 自动登录获取 cookie
  if (!qbCookie) {
    const loginRes = await new Promise((resolve, reject) => {
      const data = 'username=admin&password=adminadmin';
      const req = http.request({
        hostname: 'localhost',
        port: 8080,
        path: '/api/v2/auth/login',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(data)
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          const cookies = res.headers['set-cookie'];
          resolve({ status: res.statusCode, cookies });
        });
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
    if (loginRes.status === 200 && loginRes.cookies) {
      qbCookie = loginRes.cookies[0].split(';')[0];
    }
  }

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const headers = options.headers || {};

    // 添加 cookie
    if (qbCookie) {
      headers['Cookie'] = qbCookie;
    }

    // 如果是 FormData，提前获取 headers
    if (options.body && typeof options.body.getHeaders === 'function') {
      const formHeaders = options.body.getHeaders();
      Object.assign(headers, formHeaders);
    }

    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port || 80,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: headers
    };

    const req = http.request(reqOptions, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          json: () => Promise.resolve(JSON.parse(data)),
          text: () => Promise.resolve(data)
        });
      });
    });
    req.on('error', reject);

    if (options.body) {
      if (typeof options.body.pipe === 'function') {
        options.body.pipe(req);
        return;
      } else if (Buffer.isBuffer(options.body)) {
        req.write(options.body);
      } else if (typeof options.body === 'string') {
        req.write(options.body);
      } else {
        req.write(JSON.stringify(options.body));
      }
    }
    req.end();
  });
}

// ============ 日志工具 ============
const LOG_FILE = path.join(process.env.HOME, '.hermes', 'pt-sessions', 'logs', 'mteam-monitor-debug.log');

function debugLog(level, msg, data) {
  const ts = new Date().toISOString();
  const line = JSON.stringify({ timestamp: ts, level, msg, data: data || null }) + '\n';
  fs.appendFileSync(LOG_FILE, line);
  console.log(`[${level}] ${msg}`, data ? JSON.stringify(data) : '');
}

// ============ 超时保护 ============
const SCRIPT_START = Date.now();
const args = process.argv.slice(2);
const isFetchMovies = args.includes('--fetch-movies');
const HARD_TIMEOUT = isFetchMovies ? 300000 : 55000; // fetch-movies 模式5分钟，cron模式55秒

const hardTimeoutTimer = setTimeout(() => {
  const elapsed = Date.now() - SCRIPT_START;
  debugLog('FATAL', `脚本运行${elapsed}ms，超过硬超时${HARD_TIMEOUT}ms，强制退出`);
  process.exit(1);
}, HARD_TIMEOUT);

function clearHardTimeout() {
  clearTimeout(hardTimeoutTimer);
}

// ============ 配置 ============
const CONFIG = {
  minFreeHours: 5,           // 最少 FREE 剩余时间（小时）- 放宽到5小时
  maxSeeders: 30,            // 最大做种数
  minLeechers: 50,           // 最少下载数
  minRatio: 2.0,             // 比例>2（下载是做种的2倍以上）
  maxSizeGB: 50,             // 不超过50GB
  minYear: 2010,             // 最少年份（2010年以后）
  stopBeforeMinutes: 25,     // 到期前停止时间（25分钟，比监控间隔20分钟多5分钟缓冲）
  checkInterval: 20,         // 检查间隔（分钟）
  diskBaseReserveGB: 100,    // 基础预留空间（GB）
  diskPerExtraGB: 40,        // 每多这么多GB，允许多1个并发下载
};

// 计算允许的并发下载数
function getMaxConcurrentDownloads() {
  const freeGB = getDiskFreeSpaceGB();
  const extra = Math.max(0, freeGB - CONFIG.diskBaseReserveGB);
  const extraSlots = Math.floor(extra / CONFIG.diskPerExtraGB);
  return extraSlots;  // 100G→0个, 140G→1个, 180G→2个
}

// 检查 SN770 磁盘剩余空间（GB）
function getDiskFreeSpaceGB() {
  try {
    const { execSync } = require('child_process');
    // df -g 输出 GB 单位，取 Available 列
    const output = execSync('df -g /Volumes/SN770 2>/dev/null | tail -1', { encoding: 'utf8' }).trim();
    const parts = output.split(/\s+/);
    // df -g 格式: Filesystem Size Used Avail Capacity
    const availGB = parseInt(parts[3], 10);
    return isNaN(availGB) ? 0 : availGB;
  } catch (e) {
    debugLog('ERROR', '获取磁盘空间失败', e.message);
    return 0;
  }
}

const SESSION_DIR = path.join(process.env.HOME, '.hermes', 'pt-sessions', 'playwright-profile');
const STATE_FILE = path.join(process.env.HOME, '.hermes', 'pt-sessions', 'mteam-monitor-state.json');
const RECOMMENDATIONS_FILE = path.join(process.env.HOME, '.hermes', 'pt-sessions', 'mteam-recommendations.json');
const QB_URL = process.env.QBITTORRENT_URL || 'http://localhost:8080';

// ============ 状态管理 ============
function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
    catch (e) { debugLog('ERROR', '状态文件损坏', e.message); }
  }
  return { torrents: {}, lastCheck: 0, notifiedIds: [] };
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ============ qBittorrent 操作 ============
async function getIncompleteTorrents() {
  try {
    const response = await fetchNoProxy(`${QB_URL}/api/v2/torrents/info?limit=50`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return data
      .filter(t => t.progress < 1.0)
      .map(t => ({ hash: t.hash, name: t.name, progress: t.progress, state: t.state }));
  } catch (e) {
    debugLog('ERROR', '获取 qBittorrent 失败', e.message);
    return [];
  }
}

async function getMteamIdFromTracker(hash) {
  try {
    const response = await fetchNoProxy(`${QB_URL}/api/v2/torrents/trackers?hash=${hash}`);
    if (!response.ok) return null;
    const trackers = await response.json();
    for (const tracker of trackers) {
      const url = tracker.url || '';
      const match = url.match(/[?&]tid=(\d+)/);
      if (match) return match[1];
      const credMatch = url.match(/credential=([^&]+)/);
      if (credMatch) {
        try {
          const decoded = Buffer.from(credMatch[1], 'base64').toString('utf8');
          const tidMatch = decoded.match(/tid=(\d+)/);
          if (tidMatch) return tidMatch[1];
        } catch (e) {}
      }
    }
    return null;
  } catch (e) { return null; }
}

async function stopTorrent(hash) {
  try {
    const response = await fetchNoProxy(`${QB_URL}/api/v2/torrents/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `hashes=${hash}`
    });
    return response.ok;
  } catch (e) {
    debugLog('ERROR', '停止种子失败', e.message);
    return false;
  }
}

// ============ M-Team 页面操作 ============
async function queryFreeInfo(page, mteamId) {
  try {
    await page.goto(`https://kp.m-team.cc/detail/${mteamId}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(3000);
    const text = await page.evaluate(() => document.body.innerText);
    
    const topArea = text.substring(0, 3000);
    const hasFree = /FREE/i.test(topArea);
    
    if (!hasFree) {
      return { free: false, remaining: null, raw: null };
    }
    
    const freeLineMatch = topArea.match(/FREE[^\n]*/i);
    const freeLine = freeLineMatch ? freeLineMatch[0] : '';
    
    const timeMatch = freeLine.match(/(\d+d\s+\d+h(?:\s+\d+min)?|\d+h\s+\d+min|\d+h|\d+min)/i);
    if (timeMatch) {
      return { free: true, remaining: timeMatch[0], raw: freeLine };
    }
    
    if (/永久|permanent|unlimited/i.test(freeLine)) {
      return { free: true, remaining: 'permanent', raw: freeLine };
    }
    
    return { free: true, remaining: 'UNKNOWN_FORMAT', raw: freeLine };
  } catch (e) {
    debugLog('ERROR', `查询 FREE 信息失败 ${mteamId}`, e.message);
    return { free: false, remaining: null, raw: null };
  }
}

function parseRemaining(str) {
  if (str === 'permanent' || str === 'no_time') return Infinity;
  const days = str.match(/(\d+)d/);
  const hours = str.match(/(\d+)h/);
  const mins = str.match(/(\d+)min/);
  let ms = 0;
  if (days) ms += parseInt(days[1]) * 24 * 3600000;
  if (hours) ms += parseInt(hours[1]) * 3600000;
  if (mins) ms += parseInt(mins[1]) * 60000;
  return ms > 0 ? ms : null;
}

// ============ 核心功能 ============
async function scanHighValueFree(page, context, state, maxDownloadsPerRun = 1) {
  debugLog('INFO', '开始扫描高价值 FREE 种子');
  
  try {
    debugLog('INFO', '导航到浏览页');
    await page.goto('https://kp.m-team.cc/browse', { waitUntil: 'networkidle', timeout: 30000 });
    
    // 等待表格数据加载（最多等10秒）
    let rowsLoaded = false;
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(1000);
      const rowCount = await page.evaluate(() => document.querySelectorAll('table tbody tr').length);
      if (rowCount > 0) {
        rowsLoaded = true;
        debugLog('INFO', `表格加载完成，${rowCount} 行`);
        break;
      }
    }
    
    if (!rowsLoaded) {
      debugLog('WARN', '表格数据未加载，重试一次');
      await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
      await page.waitForTimeout(5000);
    }
    
    debugLog('INFO', '浏览页加载完成');
    
    const results = await page.evaluate(() => {
      const rows = document.querySelectorAll('table tbody tr');
      const items = [];
      rows.forEach(row => {
        const cells = row.querySelectorAll('td');
        if (cells.length >= 7) {
          const titleEl = cells[0];
          const sizeEl = cells[3];
          const seedersEl = cells[4];
          const leechersEl = cells[5];
          
          const link = titleEl.querySelector('a[href*="/detail/"]');
          const titleText = titleEl.textContent || '';
          const isFree = titleText.includes('FREE') || titleText.includes('Free');
          
          if (link && isFree) {
            const href = link.getAttribute('href');
            const match = href.match(/\/detail\/(\d+)/);
            const seeders = parseInt(seedersEl?.textContent || '0');
            const leechers = parseInt(leechersEl?.textContent || '0');
            
            const freeMatch = titleText.match(/FREE\s*(\d+d\s+\d+h(?:\s+\d+min)?|\d+h\s+\d+min|\d+h|\d+min)?/i);
            const freeRemaining = freeMatch?.[1] ? freeMatch[0] : (freeMatch ? 'no_time' : 'permanent');
            
            const categoryMatch = titleText.match(/(電影|紀錄|电影|纪录)/);
            const category = categoryMatch ? categoryMatch[1] : 'other';
            
            items.push({
              id: match ? match[1] : null,
              title: titleText.replace(/FREE(?:\s*(?:\d+d\s+\d+h(?:\s+\d+min)?|\d+h\s+\d+min|\d+h|\d+min))?/i, '').trim().substring(0, 80),
              size: sizeEl ? sizeEl.textContent.trim() : '',
              seeders,
              leechers,
              ratio: leechers / Math.max(seeders, 1),
              freeRemaining,
              category
            });
          }
        }
      });
      return items;
    });
    
    debugLog('INFO', `扫描到 ${results.length} 个 FREE 种子`);
    
    const highValue = results.filter(r => {
      const remainingMs = parseRemaining(r.freeRemaining);
      const hasEnoughTime = remainingMs === Infinity || remainingMs >= CONFIG.minFreeHours * 3600000;
      const sizeGB = parseFloat(r.size.replace(/[^0-9.]/g, '')) || 0;
      const sizeUnit = r.size.includes('TB') ? sizeGB * 1024 : sizeGB;
      const isMovieOrDoc = /(電影|紀錄|电影|纪录)/.test(r.category);
      // 从标题提取年份
      const yearMatch = r.title.match(/\b(19|20)\d{2}\b/);
      const year = yearMatch ? parseInt(yearMatch[0]) : null;
      const isRecent = year >= CONFIG.minYear;
      return r.seeders > 0 &&
             r.seeders <= CONFIG.maxSeeders && 
             r.leechers >= CONFIG.minLeechers && 
             r.ratio >= CONFIG.minRatio &&
             sizeUnit <= CONFIG.maxSizeGB &&
             hasEnoughTime &&
             isMovieOrDoc &&
             isRecent &&
             !state.notifiedIds.includes(r.id);
    }).sort((a, b) => b.ratio - a.ratio);
    
    debugLog('INFO', `筛选后高价值种子: ${highValue.length} 个`);
    
    if (highValue.length > 0) {
      console.log(`发现 ${highValue.length} 个高价值 FREE 种子:`);

      const downloaded = [];
      let downloadCount = 0;
      const pendingTagUpdates = []; // 记录待处理的标签更新任务

      for (const r of highValue) {
        // 已达本次上限，跳过剩余种子
        if (downloadCount >= maxDownloadsPerRun) {
          console.log(`\n[${r.id}] ${r.title}`);
          console.log(`   大小: ${r.size} | 比例: ${r.ratio.toFixed(1)}:1 | FREE: ${r.freeRemaining}`);
          console.log(`   → [SKIP] 本次已达下载上限 (${maxDownloadsPerRun}个)，跳过`);
          continue;
        }

        console.log(`\n[${r.id}] ${r.title}`);
        console.log(`   大小: ${r.size} | 做种: ${r.seeders} | 下载: ${r.leechers} | 比例: ${r.ratio.toFixed(1)}:1 | FREE: ${r.freeRemaining}`);

        try {
          console.log(`   → 自动下载中...`);
          const result = await downloadTorrent(context, r.id);
          if (result.success) {
            if (result.alreadyAdded) {
              console.log(`   → 种子已存在于 qBittorrent，跳过`);
              logger.logDownload({ id: r.id, title: r.title, size: r.size, status: 'already_added' });
            } else {
              console.log(`   → 下载成功: ${result.torrentPath}`);
              logger.logDownload({ id: r.id, title: r.title, size: r.size, status: 'success', path: result.torrentPath });
              downloadCount++;  // 仅新下载计入上限
            }
            downloaded.push(r);
            state.notifiedIds.push(r.id);

            // 下载成功后，延迟 10 秒等 qBittorrent 加载完种子 tracker 信息，再抓取评分并更新标签
            pendingTagUpdates.push(new Promise(async (resolve) => {
              await new Promise(r => setTimeout(r, 10000)); // 等 10 秒
              try {
                const movieInfo = await movieCache.fetchMovieInfo(page, r.id, { useWebSearch: true });
                if (movieInfo) {
                  debugLog('INFO', `电影信息已缓存 ${r.id}`, { cnTitle: movieInfo.cnTitle, doubanRating: movieInfo.doubanRating, imdbRating: movieInfo.imdbRating });
                  const updated = await movieCache.updateQbTags(r.id, movieInfo);
                  if (updated > 0) {
                    debugLog('INFO', `qB 标签已更新 ${r.id}`, { tag: movieCache.getRatingTag(movieInfo) });
                  }
                }
              } catch (e) {
                debugLog('WARN', `电影信息抓取/标签更新失败 ${r.id}`, e.message);
              }
              resolve();
            }));
          } else {
            console.error(`   → 下载失败: ${result.error}`);
            logger.logDownload({ id: r.id, title: r.title, size: r.size, status: 'failed', error: result.error });
          }
        } catch (e) {
          console.error(`   → 下载异常: ${e.message}`);
          logger.logDownload({ id: r.id, title: r.title, size: r.size, status: 'error', error: e.message });
        }
      }
      
      // 等待所有标签更新任务完成（最多等 60 秒）
      if (pendingTagUpdates.length > 0) {
        console.log(`\n[等待] ${pendingTagUpdates.length} 个种子的标签更新中...`);
        await Promise.race([
          Promise.all(pendingTagUpdates),
          new Promise(r => setTimeout(r, 60000)) // 最多等 60 秒
        ]);
        console.log('[完成] 标签更新完成');
      }
      
      if (state.notifiedIds.length > 100) {
        state.notifiedIds = state.notifiedIds.slice(-50);
      }
      
      if (downloaded.length > 0) {
        console.log(`\n[NOTIFY] 已自动下载 ${downloaded.length} 个高价值 FREE 种子:`);
        downloaded.forEach((r, i) => {
          console.log(`  ${i+1}. [${r.id}] ${r.title} (${r.size})`);
        });
      }
    } else {
      console.log('未发现新的高价值 FREE 种子');
    }
    
    return highValue;
  } catch (e) {
    debugLog('ERROR', '扫描失败', e.message);
    return [];
  }
}

async function monitorDownloads(page, state) {
  debugLog('INFO', '开始监控下载中种子');
  
  const downloading = await getIncompleteTorrents();
  debugLog('INFO', `下载中种子: ${downloading.length} 个`);
  console.log(`下载中种子: ${downloading.length} 个`);
  
  if (downloading.length === 0) return { actions: [], scheduleStops: [], hasDownloading: false, downloadingCount: 0 };
  
  const actions = [];
  
  for (const torrent of downloading) {
    const hash = torrent.hash;
    const name = torrent.name;
    const progress = torrent.progress;
    
    if (progress >= 1.0) {
      console.log(`\n跳过已完成: ${name.substring(0, 50)}...`);
      continue;
    }
    
    console.log(`\n检查: ${name.substring(0, 50)}...`);
    
    let mteamId = state.torrents[hash]?.mteamId;
    if (!mteamId) {
      mteamId = await getMteamIdFromTracker(hash);
      if (mteamId) console.log(`  从 tracker 提取到 ID: ${mteamId}`);
    } else {
      console.log(`  使用已有 ID: ${mteamId}`);
    }
    
    if (!mteamId) {
      console.log('  ⚠️ 无法获取 M-Team ID，跳过');
      continue;
    }
    
    const freeInfo = await queryFreeInfo(page, mteamId);
    console.log(`  FREE: ${freeInfo.free ? '是' : '否'}, 剩余: ${freeInfo.remaining || 'N/A'}`);
    
    if (!state.torrents[hash]) state.torrents[hash] = {};
    state.torrents[hash] = {
      ...state.torrents[hash],
      name, mteamId, lastCheck: Date.now(),
      free: freeInfo.free, remaining: freeInfo.remaining
    };
    
    if (!freeInfo.free) {
      console.log('  ❌ 已不是 FREE，停止下载');
      if (await stopTorrent(hash)) {
        actions.push({ hash, name, action: 'stopped', reason: 'not_free' });
        state.torrents[hash].stoppedAt = Date.now();
      }
    } else if (freeInfo.remaining === 'permanent' || freeInfo.remaining === 'no_time') {
      console.log('  ✅ 永久 FREE 或暂无失效时间，继续下载');
    } else if (freeInfo.remaining === 'UNKNOWN_FORMAT') {
      console.log(`  ⚠️ FREE 时间格式无法解析: ${freeInfo.raw}`);
      actions.push({ hash, name, action: 'warn', reason: 'unknown_format', raw: freeInfo.raw });
    } else {
      const remainingMs = parseRemaining(freeInfo.remaining);
      if (remainingMs !== null) {
        const stopThreshold = CONFIG.stopBeforeMinutes * 60 * 1000;
        
        if (remainingMs <= stopThreshold) {
          console.log(`  ⏰ FREE 即将到期 (${freeInfo.remaining})，立即停止下载`);
          if (await stopTorrent(hash)) {
            actions.push({ hash, name, action: 'stopped', remaining: freeInfo.remaining });
            state.torrents[hash].stoppedAt = Date.now();
          }
        } else {
          const stopAt = new Date(Date.now() + remainingMs - stopThreshold);
          console.log(`  ⏰ FREE 剩余 ${freeInfo.remaining}，将在 ${stopAt.toLocaleTimeString()} 停止`);
        }
      } else {
        console.log(`  ⚠️ 无法解析剩余时间: ${freeInfo.remaining}`);
        actions.push({ hash, name, action: 'warn', reason: 'parse_failed', remaining: freeInfo.remaining });
      }
    }
  }
  
  return { actions, scheduleStops: [], hasDownloading: true, downloadingCount: downloading.length };
}
// 下载种子到 qBittorrent（复用当前 context）
async function downloadTorrent(context, torrentId) {
  const page = context.pages()[0] || await context.newPage();
  
  try {
    debugLog('INFO', `开始下载种子 ${torrentId}`);
    await page.goto(`https://kp.m-team.cc/detail/${torrentId}`, {
      waitUntil: 'domcontentloaded', timeout: 60000
    });
    await page.waitForTimeout(3000);
    
    if (page.url().includes('login')) {
      debugLog('ERROR', '未登录，无法下载');
      return { success: false, error: 'not_logged_in' };
    }
    
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    
    // 关闭可能的弹窗（点击确认按钮或关闭按钮）
    try {
      // 尝试点击确认按钮（常见弹窗）
      await page.click('button:has-text("確認"), button:has-text("确定"), button:has-text("OK"), .ant-modal-close', { timeout: 2000 });
      await page.waitForTimeout(500);
    } catch (e) {
      // 没有弹窗或关闭失败，继续
    }
    
    // 使用 Playwright 的下载事件
    debugLog('INFO', '等待下载事件');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.click('button:has-text("下載")')
    ]);
    
    const downloadPath = await download.path();
    debugLog('INFO', `浏览器下载完成: ${downloadPath}`);
    
    // 复制到 Downloads 目录
    const downloadsDir = path.join(process.env.HOME, 'Downloads');
    const torrentPath = path.join(downloadsDir, `mteam_${torrentId}.torrent`);
    fs.copyFileSync(downloadPath, torrentPath);
    debugLog('INFO', `已复制到: ${torrentPath}`);
    
    // 添加到 qBittorrent（使用 Python requests，更可靠）
    debugLog('INFO', `准备添加到 qBittorrent: ${torrentPath}`);
    
    const { execSync } = require('child_process');
    let addResult;
    try {
      const pythonScript = `
import requests
import warnings
warnings.filterwarnings('ignore')

qb = 'http://localhost:8080'

# 登录
login_res = requests.post(f'{qb}/api/v2/auth/login', 
                          data={'username':'admin','password':'adminadmin'})
print(f'LOGIN_STATUS:{login_res.status_code}')

if login_res.status_code != 200:
    print(f'LOGIN_FAILED:{login_res.text}')
    exit(1)

cookies = login_res.cookies

# 添加种子
files = {'torrents': open('${torrentPath}', 'rb')}
add_res = requests.post(f'{qb}/api/v2/torrents/add', files=files, cookies=cookies)
print(f'ADD_STATUS:{add_res.status_code}')
print(f'ADD_RESPONSE:{add_res.text}')

# 检查是否添加成功
info_res = requests.get(f'{qb}/api/v2/torrents/info?limit=200', cookies=cookies)
if info_res.status_code == 200:
    torrents = info_res.json()
    for t in torrents:
        if '${torrentId}' in t['name'] or 'Lenny' in t['name']:
            print(f'FOUND_HASH:{t[\"hash\"]}')
            print(f'FOUND_NAME:{t[\"name\"][:80]}')
            break
    else:
        print('NOT_FOUND')
else:
    print(f'INFO_FAILED:{info_res.status_code}')
`;
      
      const output = execSync('python3 -c "' + pythonScript.replace(/"/g, '\\"') + '"', {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '' }
      });
      
      debugLog('INFO', `Python 添加脚本输出`, { output: output.trim() });
      
      // 解析输出
      const lines = output.trim().split('\n');
      const addStatus = lines.find(l => l.startsWith('ADD_STATUS:'))?.split(':')[1];
      const addResponse = lines.find(l => l.startsWith('ADD_RESPONSE:'))?.split(':')[1];
      const foundHash = lines.find(l => l.startsWith('FOUND_HASH:'))?.split(':')[1];
      
      if (foundHash) {
        debugLog('INFO', `种子已成功添加到 qBittorrent，hash: ${foundHash}`);
        addResult = { success: true, torrentPath };
      } else if (addStatus === '200' && (addResponse === 'Ok.' || addResponse === 'Ok')) {
        // API 返回 200 + Ok. 但二次查找未匹配到（种子名不含 torrentId）
        debugLog('INFO', `qBittorrent API 添加成功 (200 Ok)，二次查找未匹配名称`);
        addResult = { success: true, torrentPath };
      } else if (addResponse === 'Fails.' || addResponse === 'Fails') {
        debugLog('WARN', `qBittorrent 返回 Fails，种子可能已存在或添加失败`);
        addResult = { success: true, torrentPath, alreadyAdded: true };
      } else {
        debugLog('ERROR', `qBittorrent 添加失败: ${addStatus} ${addResponse}`);
        addResult = { success: false, error: `qb_add_failed: ${addStatus} ${addResponse}` };
      }
    } catch (e) {
      debugLog('ERROR', `Python 添加脚本失败`, { message: e.message, stderr: e.stderr?.toString() });
      addResult = { success: false, error: `python_add_failed: ${e.message}` };
    }
    
    return addResult;
  } catch (e) {
    debugLog('ERROR', `下载异常`, { message: e.message, code: e.code });
    return { success: false, error: e.message || 'unknown_error' };
  }
}

// ============ 主函数 ============
async function main() {
  const args = process.argv.slice(2);
  const showStatus = args.includes('--status');
  const fetchMovies = args.includes('--fetch-movies');
  const state = loadState();
  
  debugLog('INFO', 'M-Team 监控启动', { pid: process.pid, args });
  
  if (showStatus) {
    console.log('=== M-Team 监控状态 ===');
    console.log(`最后检查: ${state.lastCheck ? new Date(state.lastCheck).toLocaleString() : '从未'}`);
    console.log(`已通知种子: ${state.notifiedIds.length} 个`);
    console.log(`监控下载: ${Object.keys(state.torrents).length} 个`);
    for (const [hash, info] of Object.entries(state.torrents)) {
      const status = info.stoppedAt ? '已停止' : (info.free ? `FREE ${info.remaining || '?'}` : '非 FREE');
      console.log(`  ${info.name?.substring(0, 40) || hash}... [${status}]`);
    }
    clearHardTimeout();
    return;
  }

  // 批量补全电影信息模式
  if (fetchMovies) {
    console.log('=== 批量补全电影信息 ===');
    const mteamIds = Object.values(state.torrents)
      .map(t => t.mteamId)
      .filter(id => id && !movieCache.getCached(id));
    
    if (mteamIds.length === 0) {
      console.log('所有种子已有电影信息缓存');
      clearHardTimeout();
      return;
    }
    
    console.log(`需要补全 ${mteamIds.length} 个种子的电影信息`);
    
    let context;
    try {
      context = await chromium.launchPersistentContext(SESSION_DIR, {
        headless: true, viewport: { width: 1280, height: 800 }
      });
    } catch (e) {
      console.error('ERROR: 无法启动浏览器:', e.message);
      clearHardTimeout();
      return;
    }
    
    const page = context.pages()[0] || await context.newPage();
    
    // 检查登录
    try {
      await page.goto('https://kp.m-team.cc/index', { waitUntil: 'networkidle', timeout: 15000 });
      await page.waitForTimeout(2000);
    } catch (e) {
      console.error('导航失败:', e.message);
      await context.close();
      clearHardTimeout();
      return;
    }
    
    if (page.url().includes('login')) {
      console.log('ERROR: M-Team 未登录');
      await context.close();
      clearHardTimeout();
      return;
    }
    
    const results = await movieCache.batchFetchMissing(page, mteamIds, { delayMs: 2000, useWebSearch: true });
    console.log('\n=== 补全结果 ===');
    let success = 0, cached = 0, failed = 0;
    results.forEach(r => {
      if (r.status === 'fetched') success++;
      else if (r.status === 'cached') cached++;
      else failed++;
    });
    console.log(`成功: ${success} | 已有缓存: ${cached} | 失败: ${failed}`);
    
    // 显示失败项
    const failedItems = results.filter(r => r.status === 'error');
    if (failedItems.length > 0) {
      console.log('\n失败项:');
      failedItems.forEach(r => console.log(`  [${r.id}] ${r.error}`));
    }
    
    await context.close();
    clearHardTimeout();
    return;
  }
  
  console.log(`[${new Date().toLocaleString()}] M-Team 综合监控启动`);
  
  let context;
  try {
    debugLog('INFO', '启动 Playwright');
    context = await chromium.launchPersistentContext(SESSION_DIR, {
      headless: true, viewport: { width: 1280, height: 800 }
    });
    debugLog('INFO', 'Playwright 启动成功');
  } catch (e) {
    debugLog('FATAL', 'Playwright 启动失败', e.message);
    console.error('ERROR: 无法启动浏览器:', e.message);
    clearHardTimeout();
    return;
  }
  
  const page = context.pages()[0] || await context.newPage();
  
  // 检查登录
  debugLog('INFO', '检查 M-Team 登录状态');
  try {
    await page.goto('https://kp.m-team.cc/index', { waitUntil: 'networkidle', timeout: 15000 });
    await page.waitForTimeout(2000);
  } catch (e) {
    debugLog('ERROR', '导航到首页失败', e.message);
    await context.close();
    clearHardTimeout();
    return;
  }
  
  if (page.url().includes('login')) {
    debugLog('ERROR', 'M-Team 未登录');
    console.log('ERROR: M-Team 未登录');
    await context.close();
    clearHardTimeout();
    return;
  }
  debugLog('INFO', 'M-Team 已登录');
  
  // 1. 先检查下载中种子并做必要的停止动作
  const { actions, downloadingCount } = await monitorDownloads(page, state);
  actions.forEach(action => logger.logStopAction({
    hash: action.hash,
    name: action.name,
    reason: action.reason || action.action,
    remaining: action.remaining
  }));

  // 2. 根据磁盘空间计算允许并发数，决定是否扫描 FREE
  const freeGB = getDiskFreeSpaceGB();
  const maxConcurrent = getMaxConcurrentDownloads();
  const canDownloadMore = downloadingCount < maxConcurrent;

  console.log(`\n[DISK] 剩余空间: ${freeGB}GB | 允许并发: ${maxConcurrent}个 | 当前下载中: ${downloadingCount}个`);

  let newFree = [];
  if (!canDownloadMore) {
    debugLog('INFO', `下载中${downloadingCount}个已达上限${maxConcurrent}，跳过 FREE 扫描`);
    console.log(`[SKIP] 下载中(${downloadingCount}) >= 上限(${maxConcurrent})，本次不扫描 FREE 种子`);
  } else {
    const slots = maxConcurrent - downloadingCount;
    debugLog('INFO', `还可下载 ${slots} 个，开始扫描 FREE`);
    console.log(`[OK] 还可下载 ${slots} 个，开始扫描 FREE 种子`);
    newFree = await scanHighValueFree(page, context, state, slots);
    newFree.forEach(seed => logger.logHighValueSeed(seed));
  }
  
  state.lastCheck = Date.now();
  
  // 清理已完成的种子记录
  const sevenDaysAgo = Date.now() - 7 * 24 * 3600000;
  for (const hash of Object.keys(state.torrents)) {
    const info = state.torrents[hash];
    if (info.stoppedAt && info.stoppedAt < sevenDaysAgo) {
      delete state.torrents[hash];
    }
  }
  
  saveState(state);
  
  debugLog('INFO', '关闭浏览器');
  await context.close();
  
  // 记录每日扫描结果
  logger.logDailyScan({
    freeCount: newFree.length,
    highValueCount: newFree.length,
    newFreeIds: newFree.map(s => s.id),
    expiringSoon: actions.filter(a => a.action === 'stopped').map(a => a.name),
    totalMonitored: Object.keys(state.torrents).length
  });
  
  // 保存推荐到文件
  const recommendations = {
    timestamp: new Date().toISOString(),
    newFree: newFree.map(r => ({
      rank: 0,
      id: r.id,
      title: r.title,
      size: r.size,
      seeders: r.seeders,
      leechers: r.leechers,
      ratio: parseFloat(r.ratio.toFixed(1)),
      freeRemaining: r.freeRemaining,
      downloadCommand: `node mteam_state_machine.js download ${r.id}`
    })),
    actions: actions.map(a => ({
      hash: a.hash,
      name: a.name,
      action: a.action,
      reason: a.reason,
      remaining: a.remaining
    }))
  };
  recommendations.newFree.forEach((r, i) => r.rank = i + 1);
  fs.writeFileSync(RECOMMENDATIONS_FILE, JSON.stringify(recommendations, null, 2));
  
  // 条件输出
  const hasNotification = newFree.length > 0 || actions.length > 0;
  
  if (hasNotification) {
    console.log(`\n[${new Date().toLocaleString()}] M-Team 监控通知`);
    
    if (newFree.length > 0) {
      console.log(`\n🎯 发现 ${newFree.length} 个新高价值 FREE 种子！`);
      newFree.forEach((r, i) => {
        console.log(`\n${i+1}. ${r.title}`);
        console.log(`   ID: ${r.id} | 大小: ${r.size}`);
        console.log(`   做种: ${r.seeders} | 下载: ${r.leechers} | 比例: ${r.ratio.toFixed(1)}:1`);
        console.log(`   FREE: ${r.freeRemaining}`);
      });
    }
    
    if (actions.length > 0) {
      console.log('\n✋ 已停止的种子:');
      actions.forEach(a => console.log(`   - ${a.name.substring(0, 45)}... [${a.reason || a.action}]`));
    }
    
    console.log(`\n推荐已保存: ${RECOMMENDATIONS_FILE}`);
  }
  
  const elapsed = Date.now() - SCRIPT_START;
  debugLog('INFO', `监控完成，运行 ${elapsed}ms`);
  clearHardTimeout();
}

main().catch(e => {
  debugLog('FATAL', '未捕获异常', e.message);
  console.error('程序错误:', e);
  clearHardTimeout();
  process.exit(1);
});
