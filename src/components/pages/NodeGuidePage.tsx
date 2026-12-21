import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Activity, ArrowLeft, Bot, BookOpen, Check, CheckCircle2, Copy, FileCode2, Info, KeyRound, Lightbulb, Server, Wrench } from "lucide-react";
import { useLocale } from "../../lib/locale";
import "./nodes.css";

// Public step-by-step guide for contributors adding a GPU host (/nodes/guide).
// Contains no secrets: keys and codes are handed out privately.
function Code({ text }: { text: string }) {
  const { t } = useLocale();
  const [done, setDone] = useState(false);
  return <div className="nu-code"><pre>{text}</pre>
    <button type="button" className="nu-icon" aria-label={t("複製", "Copy")} title={t("複製", "Copy")}
      onClick={() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => undefined)}>
      {done ? <Check size={16} /> : <Copy size={16} />}
    </button></div>;
}
const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) =>
  <section className="nu-step" id={`step-${n}`}><h2><span className="nu-step-n">{n}</span>{title}</h2>{children}</section>;
const Tip = ({ children }: { children: ReactNode }) => <div className="nu-tip"><Lightbulb size={18} aria-hidden="true" /><div>{children}</div></div>;
const Ok = ({ children }: { children: ReactNode }) => <p className="nu-ok"><CheckCircle2 size={18} aria-hidden="true" /><span>{children}</span></p>;

export function NodeGuidePage() {
  const { t } = useLocale();
  const origin = typeof location === "undefined" ? "https://hpclab.thu.edu.tw" : location.origin;
  const install = `curl -fsSL ${origin}/agent/install.sh | sudo sh -s -- --code 你的註冊碼 --name "教安組-1" --place "教安組"`;
  const winPrefix = `[Net.ServicePointManager]::SecurityProtocol='Tls12'; & ([scriptblock]::Create((irm ${origin}/agent/install.ps1)))`;
  const winInstall = `${winPrefix} -Code 你的註冊碼 -Name "教安組-W1" -Place "教安組"`;
  const trouble: [string, string, string][] = [
    [t("狀態顯示「驅動待重開機」", "Shows “Reboot needed”"), t("NVIDIA 驅動更新後還沒重開機", "Driver updated, host not rebooted"), t("重開機，之後會自己恢復，不用重裝", "Reboot; it recovers by itself")],
    [t("status 顯示 no-driver", "status: no-driver"), t("沒有安裝 NVIDIA 驅動", "No NVIDIA driver"), t("裝好驅動後會自動開始回報 GPU", "Install it; GPU reporting starts automatically")],
    [t("status 顯示 timeout", "status: timeout"), t("nvidia-smi 卡住沒回應", "nvidia-smi hangs"), t("多半要重開機", "Usually needs a reboot")],
    [t("安裝時 HTTP 401", "HTTP 401 while installing"), t("註冊碼錯誤、過期或用完", "Code wrong, expired or used up"), t("到管理頁產生新的註冊碼", "Create a new code")],
    [t("website: unreachable", "website: unreachable"), t("主機連不到官網", "Host can't reach the site"), t("先測 curl -sI 官網；單位要走 proxy 時加 --proxy", "Test with curl -sI; add --proxy if your network needs one")],
    [t("website: HTTP 401", "website: HTTP 401"), t("這台已被刪除或撤銷", "Host was deleted or revoked"), t("用新註冊碼加 --reenroll 重裝", "Reinstall with a new code and --reenroll")],
  ];

  return <main className="nodes-ui">
    <header className="nu-band"><div className="nu-wrap">
      <Link className="nu-crumb" to="/nodes"><ArrowLeft size={16} />{t("我的 GPU 節點", "My GPU nodes")}</Link>
      <div className="nu-band-row">
        <div>
          <h1><BookOpen size={30} aria-hidden="true" />{t("GPU 節點設定指南", "GPU node setup guide")}</h1>
          <p>{t("用一行指令把 GPU 主機接上實驗室官網的即時監控。主機不用開防火牆、不用固定 IP，顯示卡會自動偵測。", "Connect a GPU host to the lab's live monitor with one command. No firewall changes or fixed IP needed; GPUs are detected automatically.")}</p>
          <div className="nu-actions" style={{ marginTop: 20 }}>
            <Link className="nu-btn pri" to="/nodes"><KeyRound size={16} />{t("前往管理頁", "Open node manager")}</Link>
            <Link className="nu-btn" to="/gpus"><Activity size={16} />{t("GPU 即時監控", "Live GPU monitor")}</Link>
            <a className="nu-btn" href="/agent/guide.md"><Bot size={16} />{t("給 AI agent 的說明檔", "Guide for AI agents")}</a>
          </div>
        </div>
        <div className="nu-prereq"><Info size={22} aria-hidden="true" /><div>
          <strong>{t("前置準備", "Before you start")}</strong>
          <ul>
            <li>{t("協作者金鑰（hpc_ 開頭，管理者私訊給你）", "A contributor key (hpc_…, sent to you privately)")}</li>
            <li>{t("Linux 主機：systemd、python3 3.6 以上、sudo 權限", "Linux: systemd, python3 ≥ 3.6 and sudo")}</li>
            <li>{t("Windows 10／11：系統管理員權限、能連到 python.org", "Windows 10/11: administrator rights; can reach python.org")}</li>
            <li>{t("主機能連到 hpclab.thu.edu.tw", "The host can reach hpclab.thu.edu.tw")}</li>
          </ul>
        </div></div>
      </div>
    </div></header>

    <div className="nu-wrap nu-main"><div className="nu-guide">
      <div className="nu-steps">
        <Step n={1} title={t("登入管理頁", "Sign in")}>
          <ol>
            <li>{t("打開", "Open")} <Link to="/nodes">{origin}/nodes</Link>{t("。", ".")}</li>
            <li>{t("貼上協作者金鑰，按「登入」。", "Paste your contributor key and press “Sign in”.")}</li>
            <li>{t("登入後只會看到你自己安裝的主機，別人的看不到也改不到。", "You see only the hosts you installed.")}</li>
          </ol>
          <Tip>{t("金鑰只放在私訊裡，不要貼到群組、git 或截圖。外流的話請管理者停用，重新給你一把。", "Keep the key in private messages only. If it leaks, ask the admin to disable it and issue a new one.")}</Tip>
        </Step>

        <Step n={2} title={t("產生註冊碼", "Create an enrolment code")}>
          <ol>
            <li>{t("按右上角「新增節點」。", "Press “Add a node”.")}</li>
            <li>{t("填用途（例如「教安組」）、有效天數、要裝幾台，按「產生」。", "Fill in a label, valid days and number of hosts, then “Create”.")}</li>
            <li><strong>{t("按複製圖示，把整行安裝指令複製下來。", "Copy the whole install command.")}</strong> {t("為了安全，這行指令只會顯示這一次。", "It is shown only once.")}</li>
          </ol>
          <Tip>{t("一個註冊碼可以裝好幾台，過期或用完就失效；勾「不限天數」就不會過期。忘了複製也沒關係，再產生一個新的就好，舊的可以按停用。", "One code can install several hosts. Missed the copy? Create another and disable the old one.")}</Tip>
        </Step>

        <Step n={3} title={t("在主機上執行安裝指令", "Run the install command on the host")}>
          <p>{t("管理頁會給 Linux 和 Windows 各一行，依主機的系統選一行，同一個註冊碼兩種都能用。", "The manager shows one line for Linux and one for Windows; the same code works for both.")}</p>
          <h3 className="nu-os">Linux</h3>
          <p>{t("用有 sudo 的帳號登入主機，貼上指令：", "On the host, as a user with sudo, paste:")}</p>
          <Code text={install} />
          <h3 className="nu-os">Windows</h3>
          <p>{t("在開始功能表搜尋 PowerShell，按右鍵「以系統管理員身分執行」，貼上指令。第一次會從 python.org 下載程式專用的 Python（約 11 MB，已鎖定版本並驗證檔案），不影響電腦上原本的 Python。", "Open PowerShell with “Run as administrator” and paste. The first run downloads a private, pinned Python from python.org (about 11 MB, checksum verified); any Python already on the PC is untouched.")}</p>
          <Code text={winInstall} />
          <p>{t("Windows 版以「工作排程器」的 SYSTEM 工作執行，開機自動啟動、不用有人登入，停掉也會在幾分鐘內自動重啟。", "On Windows it runs as a SYSTEM scheduled task: starts at boot, needs no one logged in, and restarts itself within minutes if stopped.")}</p>
          <ul>
            <li><code>--name</code>（Windows：<code>-Name</code>）：{t("你認得的名字，只有管理頁看得到。公開頁面只顯示 GPU 編號（例如 4090-3）。不要放 IP。", "A name for you, seen only in the manager. The public page shows a GPU number such as 4090-3. No IPs.")}</li>
            <li><code>--place</code>（Windows：<code>-Place</code>）：{t("公開頁面顯示的位置。", "Location shown publicly.")}</li>
            <li>{t("單位上網要走 proxy 時，加", "If your network needs a proxy, add")} <code>--proxy http://proxy主機:埠</code>{t("（Windows：", " (Windows: ")}<code>-Proxy</code>{t("）。", ").")}</li>
            <li>{t("顯示卡不用填，程式會自己讀 nvidia-smi；之後換卡、加卡也會自動更新。", "No need to enter GPUs; they are read from nvidia-smi and update automatically.")}</li>
          </ul>
          <Ok>{t("看到「now shown on the website」和「installed and running」就完成了。", "Done when you see “now shown on the website” and “installed and running”.")}</Ok>
        </Step>

        <Step n={4} title={t("確認已經上線", "Check it is live")}>
          <p>{t("在主機上執行（Windows 請開新的系統管理員 PowerShell，不用打 sudo）：", "On the host, run (on Windows, in a new Administrator PowerShell, without sudo):")}</p>
          <Code text="sudo hpclab-agent status" />
          <ul>
            <li><code>config : ok</code></li>
            <li><code>nvidia-smi : ok</code>，{t("並列出每張卡", "listing each card")}</li>
            <li><code>website : HTTP 200, approved</code>{t("（或 reachable; the service is already reporting）", " (or “reachable; the service is already reporting”)")}</li>
          </ul>
          <Ok>{t("打開 GPU 即時監控頁，約 10 秒內會看到新機器，數字每 5 秒更新。管理頁也會顯示「連線中」。", "Within about 10 seconds the host appears on the live monitor, updating every 5 seconds, and shows “Online” in the manager.")}</Ok>
        </Step>

        <Step n={5} title={t("之後怎麼管理", "Managing your hosts")}>
          <ul>
            <li><strong>{t("修改", "Edit")}</strong>：{t("在管理頁按鉛筆圖示，改名稱或位置。", "Press the pencil to change name or location.")}</li>
            <li><strong>{t("暫時不公開", "Hide")}</strong>：{t("按眼睛圖示隱藏，再按一次重新公開。主機會繼續回報。", "Press the eye to hide; press again to show. The host keeps reporting.")}</li>
            <li><strong>{t("刪除", "Delete")}</strong>：{t("按垃圾桶圖示。主機要退役時，在主機上執行下面這行，會一併從官網刪除：", "Press the bin. When retiring a host, run this on it; it also removes the host from the site:")}</li>
          </ul>
          <Code text={`curl -fsSL ${origin}/agent/install.sh | sudo sh -s -- --uninstall`} />
          <p>{t("Windows（系統管理員 PowerShell）：", "Windows (Administrator PowerShell):")}</p>
          <Code text={`${winPrefix} -Uninstall`} />
          <ul>
            <li><strong>{t("升級", "Upgrade")}</strong>：{t("重跑安裝指令，不用帶註冊碼，會保留原本的註冊。", "Rerun the install command without the code; the enrolment is kept.")}</li>
            <li><strong>{t("驅動更新", "Driver updates")}</strong>：{t("不用重裝。更新後還沒重開機時會顯示「驅動待重開機」，重開後自動恢復。", "No reinstall. Until you reboot it shows “Reboot needed”, then recovers.")}</li>
          </ul>
        </Step>

        <Step n={6} title={t("出問題時", "Troubleshooting")}>
          <div className="nu-scroll"><table className="nu-table nu-trouble">
            <thead><tr><th>{t("看到的狀況", "What you see")}</th><th>{t("原因", "Cause")}</th><th>{t("處理", "Fix")}</th></tr></thead>
            <tbody>{trouble.map(r => <tr key={r[0]}><td>{r[0]}</td><td>{r[1]}</td><td>{r[2]}</td></tr>)}</tbody>
          </table></div>
          <Tip>{t("看服務紀錄：", "Service log: ")}<code>journalctl -u hpclab-agent -n 50</code>{t("（只記錄狀態變化，不含金鑰）。", " (state changes only, never the key).")}</Tip>
        </Step>
      </div>

      <aside className="nu-side">
        <section className="nu-card">
          <div className="nu-card-head"><h2>{t("相關資源", "Resources")}</h2></div>
          <Link to="/nodes"><Server size={18} /><span>{t("我的 GPU 節點", "My GPU nodes")}<small>{t("新增、修改、隱藏、刪除", "Add, edit, hide, delete")}</small></span></Link>
          <Link to="/gpus"><Activity size={18} /><span>{t("GPU 即時監控", "Live GPU monitor")}<small>{t("公開頁面，每 5 秒更新", "Public, updates every 5 s")}</small></span></Link>
          <a href="/agent/guide.md"><Bot size={18} /><span>{t("給 AI agent 的說明檔", "Guide for AI agents")}<small>{t("Markdown，可直接交給 agent 照做", "Markdown an agent can follow")}</small></span></a>
          <a href="/agent/install.sh"><FileCode2 size={18} /><span>{t("安裝程式原始碼（Linux）", "Installer source (Linux)")}<small>{t("執行前可以先看內容", "Read it before running")}</small></span></a>
          <a href="/agent/install.ps1"><FileCode2 size={18} /><span>{t("安裝程式原始碼（Windows）", "Installer source (Windows)")}<small>{t("執行前可以先看內容", "Read it before running")}</small></span></a>
        </section>
        <section className="nu-card">
          <div className="nu-card-head"><h2><Wrench size={18} />{t("需要幫助？", "Need help?")}</h2></div>
          <div className="nu-card-body"><p className="nu-note">{t("金鑰、註冊碼或主機狀態有問題，請聯絡實驗室網站管理者。不要為了接監控去改防火牆、驅動或叢集設定。", "For keys, codes or host problems, contact the lab website admin. Don't change firewalls, drivers or cluster settings for monitoring.")}</p></div>
        </section>
      </aside>
    </div></div>
  </main>;
}
