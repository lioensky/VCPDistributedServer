# HealthQuery

HealthQuery 是 VCP 的同步 Python 插件。通过 Google Health API v4 只读查询已同步到 Google Health 的活动、心率和睡眠数据。商店中的插件名保持为 HealthQuery。

## 从 2.x 升级

2.x 使用已停用的 Fitbit Web API。升级到 3.1 后，请按下方步骤配置 Google OAuth 桌面客户端并重新授权。旧 Fitbit 客户端、刷新令牌及其配置可保留备份。默认使用 Google Health。

## 配置与授权

1. 在自己的 [Google Cloud 项目](https://console.cloud.google.com/) 启用 **Google Health API**（health.googleapis.com）。打开 Google Auth Platform 创建桌面 OAuth 客户端，将客户端 JSON 保存到仅本机用户可读的位置。
2. 在项目的 **Data Access** 添加并保存下列四项只读范围。授权时使用拥有已迁移 Fitbit 数据的 Google 账号。个人自用项目可选 Personal 模式，详见 [Google Health 设置指南](https://developers.google.com/health/setup)和 [Google Auth Platform](https://support.google.com/cloud/answer/15544987)。

   - https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly
   - https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly
   - https://www.googleapis.com/auth/googlehealth.sleep.readonly
   - https://www.googleapis.com/auth/googlehealth.profile.readonly

3. 用 VCP 插件管理面板配置，或在插件目录内复制配置模板后编辑。手动安装需要 Python 3.9 或更新版本。

~~~powershell
python -m pip install -r requirements.txt
Copy-Item config.env.example config.env
~~~

~~~dotenv
HEALTH_BACKEND=google_health
GOOGLE_HEALTH_CLIENT_SECRET_FILE=
GOOGLE_HEALTH_REDIRECT_URI=http://localhost:8129/
GOOGLE_HEALTH_TOKEN_FILE=google_health_tokens.json
~~~

将 GOOGLE_HEALTH_CLIENT_SECRET_FILE 填为桌面 OAuth 客户端 JSON 的绝对路径。回调在运行插件的电脑上监听。保持默认时，应在同一台电脑上打开授权页面。

4. 在 Windows 执行 authorize_google_health.bat，或在插件目录运行下列命令。浏览器同意后插件保存本机令牌。插件工具 trigger_auth 也可在 VCP 主机上打开授权页。

~~~powershell
python google_health_manager.py authorize
~~~

## 使用

| 命令 | 用途 |
| --- | --- |
| auth_status | 检查 OAuth 状态，授权后用它确认连接。 |
| query_daily_summary | 步数、距离、楼层、热量和活动分钟。 |
| query_heart_rate_trend | 静息心率、心率区间和逐小时统计。 |
| query_sleep_analysis | 总睡眠、卧床时长和睡眠分期。 |
| trigger_auth | 在运行插件的电脑上启动浏览器授权。 |

三个查询命令接受 today、yesterday 或 YYYY-MM-DD。日期与查询边界优先使用 HEALTH_TIMEZONE，再用 VCP 的 DEFAULT_TIMEZONE，默认 Asia/Shanghai。心率 sample_count 表示有返回的小时数。部分指标缺失时可返回 partial_errors。结果供个人记录参考。

## 授权有效期与排错

| 现象 | 处理 |
| --- | --- |
| SERVICE_DISABLED | 确认启用 API 的项目与 OAuth 客户端 JSON 里的项目一致，等待设置生效后重试。 |
| DISALLOWED_OAUTH_SCOPES | 到 Data Access 保存上面的四项范围，再重新授权。3.1 会申请独立的 Health 授权，避免将同一客户端已有的 Drive 等授权合并。 |
| invalid_grant | 核对账号、令牌路径和项目受众。需要时重新授权。 |
| API 返回空数据 | 核对日期、数据所属账号及 Fitbit 同步状态。 |

访问令牌通常约一小时，插件会用刷新令牌续期。Personal 模式没有 7 天测试令牌期限。External / Testing 使用 Health 范围时，刷新令牌通常在授权后 7 天失效。撤销权限、刷新令牌六个月未使用等情况也会失效。参见 [Google OAuth 刷新令牌规则](https://developers.google.com/identity/protocols/oauth2/#expiration)。

## 隐私

令牌、客户端 JSON、config.env、日志和查询结果应留在有权限的本机。默认关闭详细日志。请在 VCP 中明确授权调用此插件的 Agent，并按需限制返回字段。商店安装包只包含插件源码、配置模板和文档。
