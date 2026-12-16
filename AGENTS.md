# 千刀网关维护

- 改 Provider、中间件或请求协议前，读 [当前插件模式](docs/design.md)。遇到工具丢失、空回复或子代理失败，按 [交付诊断](docs/stop-diagnosis.md) 区分问题发生在千刀上游、Magpie 转换还是桌面端交接。
- 改动请求链路或准备发版时，按 [发版验收](docs/validation.md#发版验收) 核对候选安装包。真实千刀由用户在 Codex 桌面端手动验收；CLI 只对接本机模拟上游。
