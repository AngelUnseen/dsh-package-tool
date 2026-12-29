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
    version: '0.3.10',
    新功能: [
      '方德应用支持在菜单和关于窗口中检查更新，经系统授权后安装并重启',
      'Windows 安装程序检测到已有安装时自动装回原目录并跳过位置选择'
    ],
    优化: [
      '将应用私有数据改存到独立目录，升级时自动迁移旧数据',
      '打包窗口显示小文件预读、应用归档和压缩进度',
      '同一时间只运行一个 Windows 打包任务，重复启动时提示等待',
      '降低 Windows 打包时的内存占用'
    ],
    修复: [
      '修复离线应用会话上报无法启动的问题'
    ]
  },
  {
    version: '0.3.9',
    新功能: [],
    优化: [],
    修复: [
      '修复注销后登录页账号被清空的问题'
    ]
  },
  {
    version: '0.3.8',
    新功能: [
      '关于对话框展示版本、运行平台和配置环境',
      '关于对话框支持复制版本信息',
      'Windows 下可从关于对话框直接检查更新'
    ],
    优化: [
      '工作台切换深浅色主题时，关于、检查更新和登录窗口同步换肤',
      '关于和更新窗口的版本号去掉 V 前缀',
      '应用菜单调整分组，退出登录改为注销'
    ],
    修复: [
      '修复部分 Windows 环境下更新窗口无法启动的问题'
    ]
  },
  {
    version: '0.3.7',
    新功能: [
      'Windows 应用支持在菜单中检查更新，显示下载、校验、安装和重启进度。更新窗口就绪后应用才会退出，启动失败时可重试',
      '打包成功后自动清理旧缓存，本机和方德 Docker 的专用缓存各限 5 GB'
    ],
    优化: [
      '登录页和启动状态页采用与工作台一致的标题栏，支持深浅色模式',
      '检查更新窗口沿用关于对话框的样式'
    ],
    修复: []
  },
  {
    version: '0.3.6',
    新功能: [],
    优化: [
      '关于对话框改为与原生桌面端一致的卡片样式和版本号格式'
    ],
    修复: []
  },
  {
    version: '0.3.5',
    新功能: [
      '应用菜单新增退出登录，退出后清除保存的账号密码和登录状态并回到登录页',
      '方德 DEB 安装时为当前桌面用户创建桌面快捷方式，卸载时只清理未改动的快捷方式'
    ],
    优化: [],
    修复: []
  },
  {
    version: '0.3.4',
    新功能: [
      '打包时可指定 DSH 运行时 npm 仓库，留空沿用用户本机配置'
    ],
    优化: [
      '指定仓库后，npm 和 pnpm 共用当前 profile 的独立配置，不修改用户的 .npmrc'
    ],
    修复: [
      '配置运行时仓库后，单个插件的 --registry 参数只对该插件生效'
    ]
  },
  {
    version: '0.3.3',
    新功能: [
      'dsh 版本改为下拉选择，Node.js、pnpm、Python 自动匹配对应版本'
    ],
    优化: [
      '内置 Python 换成与官方桌面版一致的完整版本，预装常用库并写入运行时清单'
    ],
    修复: [
      '修复应用启动时缺少快捷键模块的问题'
    ]
  },
  {
    version: '0.3.2',
    新功能: [
      '登录页支持记住密码和自动登录，密码本机加密存储',
      'Windows 使用 Electron 目录选择器选择工作区',
      '方德安装包提供 DeepSeek Harness 菜单项与桌面图标'
    ],
    优化: [
      '鉴权过程分阶段提示',
      '更新安装脚本与构建缓存规则',
      '登录测试增加超时保护'
    ],
    修复: [
      '无法解密已保存密码时回到登录页并显示原因',
      '插件目标参数按空格拆分',
      'registry 参数改用独立等号形式，修复私服代理源失效'
    ]
  },
  {
    version: '0.3.1',
    新功能: [
      '标题栏新增快速打包和清理缓存按钮',
      '支持查看本机和方德 Docker 缓存大小，按需清理'
    ],
    优化: [
      '打包进度精简为四步并显示用时',
      '支持查看详细打包日志',
      '并行准备文件，相同配置和文件复用已校验的安装包'
    ],
    修复: [
      '修复鉴权方式下拉菜单展开时挤动表单',
      '统一安装包选项的间距'
    ]
  },
  {
    version: '0.3.0',
    新功能: [
      '支持在 Windows 上通过 Docker Desktop 制作方德桌面安装包'
    ],
    优化: [
      '打包日志显示各阶段和总耗时',
      '并行下载物料，复用已校验的下载文件和 DSH 依赖',
      '构建输入一致时复用未签名的 Windows 应用'
    ],
    修复: [
      '生成方德安装包时统一使用 Linux 换行符，避免安装脚本无法执行'
    ]
  },
  {
    version: '0.2.1',
    新功能: [
      '提供 Windows x64 免安装版'
    ],
    优化: [],
    修复: [
      '工作台缺少原生键盘接口时改用网页版快捷键',
      '修正旧版 profile 迁移后 pnpm 指向原目录的问题'
    ]
  },
  {
    version: '0.2.0',
    新功能: [
      '内置企业登录页，支持 dshhub 账号登录',
      '支持记住密码和自动登录',
      '应用与官方客户端共用 DSH 数据目录'
    ],
    优化: [
      '登录时并行预热本地工作台，鉴权通过后再显示',
      '补充 Windows 和 Linux 安装包的自动化登录测试'
    ],
    修复: [
      '补齐方德 DEB 安装所需的维护者信息和前后处理脚本'
    ]
  },
  {
    version: '0.1.3',
    新功能: [
      '安装包预览随输入和选择实时更新，未填写项显示占位符',
      'Windows 卸载时显示清理进度和耗时日志'
    ],
    优化: [
      '简化 profile 和安装包选项文案，直接显示文件后缀',
      '将大部分 DSH 依赖打入 app.asar，减少安装卸载时处理的文件',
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
      '支持从标题旁打开更新日志'
    ],
    优化: [
      '安装包文件名改用应用版本',
      '运行日志改用简明中文提示',
      '必填项未完成时居中显示提示并指出需检查的字段'
    ],
    修复: []
  },
  {
    version: '0.1.1',
    新功能: [
      '支持单独设置应用版本',
      '安装时可选择创建桌面和开始菜单快捷方式'
    ],
    优化: [
      '下载完成后统一解压',
      '卸载时并行清理文件',
      '应用与官方客户端共用 DSH 数据目录'
    ],
    修复: [
      '修复托盘恢复时重复登录',
      '修复安装路径显示为空',
      '修复工作台菜单错位'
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
      '修复复制大文件时因占用导致打包失败'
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
