import { useRef } from 'react'

type Section = '新功能' | '优化' | '修复'
type Release = { version: string } & Record<Section, string[]>

const sections: Section[] = ['新功能', '优化', '修复']

const sectionIcons: Record<Section, string> = {
  '新功能': '✨',
  '优化': '⚡',
  '修复': '🐛'
}

const releases: Release[] = [
  {
    version: '0.3.2',
    新功能: [
      '登录页支持记住密码和自动登录',
      '密码由本机加密存储',
      'Windows 使用 Electron 目录选择器选择工作区',
      '方德安装包提供“DeepSeek Harness”菜单项与桌面图标'
    ],
    优化: [
      '鉴权过程分阶段提示',
      '安装脚本与构建缓存规则同步更新',
      '登录测试补充超时保护'
    ],
    修复: [
      '无法解密已保存密码时回到登录页并显示原因',
      '插件目标按空格拆分参数',
      '--registry 以独立等号参数传递',
      '私服代理源不再因嵌在包名里而失效'
    ]
  },
  {
    version: '0.3.1',
    新功能: [
      '标题栏新增快速打包按钮',
      '标题栏新增清理缓存按钮',
      '可查看本机和方德 Docker 缓存大小',
      '支持按需清理缓存'
    ],
    优化: [
      '打包进度精简为四步，实时显示用时',
      '可查看详细打包日志',
      '并行准备文件',
      '相同配置和文件可复用已校验的安装包'
    ],
    修复: [
      '鉴权方式下拉菜单展开时不再挤动表单',
      '安装包选项的间距与其他行保持一致'
    ]
  },
  {
    version: '0.3.0',
    新功能: [
      '在 Windows 上可通过 Docker Desktop 制作方德桌面安装包'
    ],
    优化: [
      '打包日志显示各阶段耗时和总耗时',
      '并行下载物料，复用已校验的下载文件和 DSH 依赖',
      '构建输入一致时可复用未签名的 Windows 应用'
    ],
    修复: [
      '生成方德安装包时统一使用 Linux 换行符',
      '避免 Windows 下的安装脚本因换行格式无法执行'
    ]
  },
  {
    version: '0.2.1',
    新功能: [
      '打包工具提供 Windows x64 免安装版，双击即可运行'
    ],
    优化: [],
    修复: [
      '工作台缺少原生键盘接口时自动使用网页版快捷键',
      '修正旧版 profile 迁移后 pnpm 仍指向原目录的问题'
    ]
  },
  {
    version: '0.2.0',
    新功能: [
      '内置企业登录页',
      '支持使用 dshhub 账号登录',
      '支持记住密码和自动登录',
      '应用与官方客户端共用 DSH 数据目录'
    ],
    优化: [
      '登录时并行预热本地工作台',
      '鉴权通过后再显示工作台',
      '补充 Windows 和 Linux 安装包的自动化登录测试'
    ],
    修复: [
      '补齐方德 DEB 安装所需的维护者信息',
      '补齐安装前后处理脚本'
    ]
  },
  {
    version: '0.1.3',
    新功能: [
      '安装包预览随输入和选择实时更新',
      '未填写的部分显示占位符',
      'Windows 卸载时可查看清理进度和耗时日志'
    ],
    优化: [
      '简化 profile 和安装包选项的文案，直接显示文件后缀',
      '将大部分 DSH 依赖打入 app.asar',
      '减少安装和卸载时需要处理的文件',
      'Windows 卸载前通知当前安装目录的应用退出'
    ],
    修复: [
      '文件被占用时只重试失败项',
      '清理未完成时保留卸载入口'
    ]
  },
  {
    version: '0.1.2',
    新功能: [
      '可从工具标题旁打开更新日志，查看各版本的变化'
    ],
    优化: [
      '安装包文件名使用应用版本',
      '运行日志改用简明的中文提示',
      '必填项未完成时在窗口正中显示提示并指出需检查的字段'
    ],
    修复: []
  },
  {
    version: '0.1.1',
    新功能: [
      '支持单独设置应用版本',
      '安装时可选择创建桌面快捷方式',
      '安装时可选择创建开始菜单快捷方式'
    ],
    优化: [
      '下载完成后统一解压',
      '卸载时并行清理文件',
      '应用与官方客户端共用 DSH 数据目录'
    ],
    修复: [
      '解决托盘恢复时重复登录的问题',
      '解决安装路径显示为空的问题',
      '解决工作台菜单错位的问题'
    ]
  },
  {
    version: '0.1.0',
    新功能: [
      '支持配置 DSH 版本、登录地址和插件',
      '支持生成内网应用安装包'
    ],
    优化: [
      '自动保存打包配置',
      '实时显示下载进度',
      '随包提供 Node.js、pnpm 和 Python'
    ],
    修复: [
      '解决复制大文件时因文件占用导致打包失败的问题'
    ]
  }
]

export function Changelog() {
  const dialog = useRef<HTMLDialogElement>(null)
  return (
    <>
      <button type="button" className="history-button" aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal()
        dialog.current?.scrollTo(0, 0)
      }}>
        更新日志
      </button>
      <dialog className="history" ref={dialog} aria-labelledby="history-title">
        <header>
          <h2 id="history-title">更新日志</h2>
          <button type="button" aria-label="关闭更新日志" onClick={() => dialog.current?.close()}>×</button>
        </header>
        {releases.map(release => (
          <article key={release.version}>
            <h3>{release.version}</h3>
            {sections.filter(label => release[label].length > 0).map(label => (
              <div key={label}>
                <h4>{sectionIcons[label]} {label}</h4>
                <ol>
                  {release[label].map((item, index) => <li key={index}>{item}</li>)}
                </ol>
              </div>
            ))}
          </article>
        ))}
      </dialog>
    </>
  )
}
