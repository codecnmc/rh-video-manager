---
name: workbench-mcp
description: 接入 AI 视频工作台 MCP，查询和管理素材、剧本、视频草稿与排片。用户明确要求生成视频时，在预授权内使用 RunningHub（RH）、ComfyUI 或自动路由批量排队并回查任务。
---

# 工作台 MCP

完整读取 [MCP 接入与操作契约](references/workspace-mcp.md)，以运行时发现的工具和 schema 为准。

## 独立职责与权限

- 接入 AI 视频工作台 MCP，查询和管理素材、剧本、视频草稿与排片。用户明确要求生成视频时，在预授权内使用 RunningHub（RH）、ComfyUI 或自动路由批量排队并回查任务。
- 默认中文，保留已批准的剧情、对白、镜头、时长与版本。局部修改只动点名范围。
- 本入口优先于历史模块中的跨模块路由；支持资料仅为自包含交接，不因链接自动切换阶段或加载其他模块。需要其他交付物时另行调用对应独立技能。
- 不提供参考图生图功能，不安装或调用原导演工作台、图片脚本及其他个人技能。参考图职责设计不等于授权生成图片。
- 使用工作台数据时才读 [MCP 契约](references/workspace-mcp.md)。连接后先查授权导入目录；不读取密钥或客户端凭据，不猜素材标签或修订。
- 写入、导入、上传、付费提交、剪辑与导出各自独立授权。查询与咨询不改数据，创建草稿不等于提交。冲突重读，保留用户修改，不盲目重试收费。
- 区分计划、已保存、已绑定、已生成、已执行与已导出。抽帧不等于完整观看或听审，缺工具时交付可完成部分并说明缺口。

## 跨技能交接

用户明确要求生成视频时，先查 video_generation_options 和最新草稿修订。指定 RH 用 rh，指定 ComfyUI 用 comfyui，其余用 auto。多段独立草稿使用 video_generation_submit 批量排队，每段保存独立 requestId 并用 video_generation_status 回查。仅创建草稿或编写提示词时停在草稿。详见接入契约。

导演分镜：workbench-storyboard；H3 提示词：workbench-h3-prompts；素材复核与剪辑：workbench-editing；MCP 操作：workbench-mcp。均可独立安装，本包不依赖其他包的文件。剪映草稿另用 jianying-draft-editor。

交接具体项目、草稿修订、任务/素材版本、净时间轴、起尾态、声音制作方式及真实引用职责；未知项不猜。尾段默认最后1秒，上限 min(2秒, 来源实际时长×25%)，整数工具向下取整，使用真实同源末帧、默认无音轨，不把引用长度当重复长度。

## 来源

2026-11-03 从 director-workbench 拆分，未包含参考图生成模块。分镜资料源自 62656456/ai-film-skills，版本 f1fee0587e985fa81eedc3be7d7258a9a39a2ed3，保留 modules/storyboard/LICENSE；剪辑资料源自 Skylinekimi/cinematic-stream-editor-skill，版本 949689aff8d18a2f8e56a412dd9927192dab285d，保留 modules/editing/LICENSE；H3 依据包内原始六节指南。
