# 鸟类图鉴 · B 组预测试

照片版图鉴包含 394 个鸟种。根目录的 Python 服务负责登记、10 分钟自主浏览计时、操作记录与提交。GitHub Pages 提供固定的访问入口与静态预览。

## 在本机开展预测试

在仓库根目录使用 Python 3.9 或更新版本运行：

```sh
python -B server.py
```

同一台计算机打开 [本地登记页](http://127.0.0.1:8765/)，登记后进入图鉴。若仅在本机预览，可另外运行 `python -m http.server 8000 --bind 127.0.0.1 --directory docs`，打开[本机预览入口](http://127.0.0.1:8000/)。静态预览不涉及登记、计时和实验记录。

更新时请用原数据目录重新启动服务。新登记的场次默认上限为 10 分钟，已登记的场次沿用登记时保存的上限。

## 在 GitHub Codespaces 启动

从本仓库打开 Codespace，在其终端运行：

```sh
export ATLAS_PUBLIC_ORIGIN="https://${CODESPACE_NAME}-8765.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
python3 -B server.py --host 0.0.0.0 --port 8765 --public-origin "$ATLAS_PUBLIC_ORIGIN"
```

在 **Ports** 面板转发端口 8765。需要让参与者从外部进入时，将该端口设为 **Public**。确认面板显示的 HTTPS 地址与 `ATLAS_PUBLIC_ORIGIN` 完全一致，打开该地址并检查登记页。使用其他托管平台时，将 `--public-origin` 设为该平台实际提供的 HTTPS 源地址。保持 Codespace 和 Python 进程运行。Codespace 停止后，参与者需要等待服务恢复；删除 Codespace 前应将研究数据备份到研究者的私有存储。

## 配置固定的 Pages 入口

1. 在仓库 **Settings → Pages** 选择从分支发布，目录选择 `/docs`。
2. 默认入口显示正式登记页的五段指导语和禁用的登记字段，并提示“当前仅供预览，不记录实验数据”。“预览图鉴”直接打开图鉴。
3. 实验后端启动后，在 `docs/pilot-config.js` 的字符串中填写其完整 HTTPS 源地址，仅包含协议、域名和可选端口。提交修改，等待 Pages 部署。
4. 从 Pages 打开入口。页面读取后端 `GET /api/health`，服务返回 JSON `{"service":"bird-atlas-b-pilot","ready":true}` 后自动前往真实后台登记页，参与者只填写一次。连接失败可重试或预览图鉴。健康检查不携带参与者信息，后端需允许 Pages 对此只读端点进行跨域读取。

更换后端地址时重新填写配置即可，发给参与者的 Pages 链接可以沿用。撤下实验时将地址改为空字符串。

## 数据与导出

默认数据库位于运行服务账户的主目录 `BirdAtlasStudyData` 文件夹。`research.sqlite3` 存储匿名编号、场次及事件。`identities.sqlite3` 单独保存姓名与参与者编号对照。新登记仅填写姓名，旧登记的学号保留在原有身份记录中。可通过 `ATLAS_STUDY_DATA_DIR` 或启动参数 `--data-dir` 指向其他私有目录。

```sh
python -B export_study.py
```

导出的指标汇总、操作时间线和物种详情访问表位于数据目录下的“导出”子目录。使用了自选数据目录时，在导出命令后同样加上 `--data-dir` 及该目录路径。仅在研究者确需核对身份时加上 `--with-identities`。备份数据库和导出结果时请保存到研究者的私有存储。

## 文件

- `server.py`、`export_study.py` 分别负责实验服务和研究者导出。
- `public/` 为登记、计时和日志采集界面。通过 Python 服务访问图鉴时，服务会加入这些控件。
- `docs/atlas/b/` 存放图鉴及单鸟媒体。服务和 Pages 预览共用这份资源。每个物种详情保留原图来源和署名。
- `docs/index.html` 为 Pages 入口，后端地址由 `docs/pilot-config.js` 配置。
