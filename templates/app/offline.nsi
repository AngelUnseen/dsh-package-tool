!include "MUI2.nsh"
!include "LogicLib.nsh"
Name "${PRODUCT_NAME}"
BrandingText "${PRODUCT_NAME} ${VERSION}"
ManifestDPIAware true
!define MUI_FONT "Microsoft YaHei UI"
!define MUI_FONTSIZE 9
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}-$R8"
!define EXE "${PRODUCT_NAME}.exe"
!define UNEXE "Uninstall ${PRODUCT_NAME}.exe"

!include "nsDialogs.nsh"
!include "FileFunc.nsh"
Var destination
Var browse
Var desktopBox
Var menuBox
Var desktopChoice
Var menuChoice
Var isUpdate
!macro identify
  ${StdUtils.HashText} $R8 "SHA2-256" "$INSTDIR"
  StrCpy $R9 $R8 8
  SetShellVarContext current
  SetRegView 64
!macroend
Page custom ChooseFolder CheckDestination
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  StrCpy $desktopChoice 1
  StrCpy $menuChoice 1
  StrCpy $isUpdate 0
  ; /D 已指定目录（静默覆盖更新等）时沿用该目录。
  StrCmp $INSTDIR "" detectUpgrade
  Return
  detectUpgrade:
  ; 安装记录写在 64 位注册表视图，读取前同步切换。
  SetRegView 64
  ; 枚举本应用在本用户下的安装记录；子键名为 ${APP_GUID}-<安装目录哈希>。
  StrCpy $0 0
  StrCpy $1 ""
  StrCpy $2 0
  StrCpy $3 "Software\Microsoft\Windows\CurrentVersion\Uninstall"
  enumLoop:
    EnumRegKey $4 HKCU "$3" $0
    StrCmp $4 "" enumDone
    IntOp $0 $0 + 1
    StrCpy $5 $4 37
    StrCmp $5 "${APP_GUID}-" 0 enumLoop
    ReadRegStr $5 HKCU "$3\$4" "InstallLocation"
    StrCmp $5 "" enumLoop
    IfFileExists "$5\${EXE}" 0 enumLoop
    IntOp $2 $2 + 1
    StrCpy $1 $5
    Goto enumLoop
  enumDone:
  StrCmp $2 1 detectFound
  ; 未安装过，或存在多个安装目录无法判断要更新哪个：使用默认目录并显示目录选择页。
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
  Return
  detectFound:
  ; 唯一已有安装：更新时直接使用原目录，不再显示目录选择页。
  StrCpy $INSTDIR $1
  StrCpy $isUpdate 1
FunctionEnd

; 浏览时选择父目录，编辑框总是显示最终安装路径。静默安装 /D 保留精确路径。
Function ChooseFolder
  ${If} $isUpdate == 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "安装选项" "选择 ${PRODUCT_NAME} 的安装位置和快捷方式。"
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 error 0 +2
  Abort
  ${NSD_CreateGroupBox} 0 4u 100% 62u "安装位置"
  Pop $0
  ${NSD_CreateDirRequest} 3% 20u 74% 15u "$INSTDIR"
  Pop $destination
  ${NSD_CreateBrowseButton} 79% 19u 18% 17u "浏览…"
  Pop $browse
  ${NSD_OnClick} $browse BrowseParent
  ${NSD_CreateLabel} 3% 41u 94% 20u "请选择安装目录。"
  Pop $0
  ${NSD_CreateGroupBox} 0 74u 100% 58u "快捷方式"
  Pop $0
  ${NSD_CreateCheckbox} 3% 89u 94% 14u "创建桌面快捷方式"
  Pop $desktopBox
  ${NSD_Check} $desktopBox
  ${NSD_CreateCheckbox} 3% 107u 94% 14u "在开始菜单中创建快捷方式"
  Pop $menuBox
  ${NSD_Check} $menuBox
  nsDialogs::Show
FunctionEnd

Function BrowseParent
  Pop $0
  ${NSD_GetText} $destination $1
  ${GetParent} "$1" $2
  nsDialogs::SelectFolderDialog "选择父文件夹，将自动补全 ${PRODUCT_NAME} 目录。" "$2"
  Pop $1
  StrCmp $1 error done
  StrCmp $1 "" done
  ${GetFileName} "$1" $2
  StrCmp $2 "${PRODUCT_NAME}" selected
  ; GetFullPathName 对尚不存在的子目录可能返回空字符串。
  StrCpy $2 $1 1 -1
  StrCmp $2 "\" 0 +2
  StrCpy $1 $1 -1
  StrCpy $1 "$1\${PRODUCT_NAME}"
  selected:
    ${NSD_SetText} $destination "$1"
  done:
FunctionEnd

Function CheckDestination
  IfSilent validate
  ${NSD_GetText} $destination $INSTDIR
  ${NSD_GetState} $desktopBox $desktopChoice
  ${NSD_GetState} $menuBox $menuChoice
  validate:
  ${GetRoot} "$INSTDIR" $0
  StrCmp $0 "" invalid
  StrCmp "$INSTDIR" "$0" invalid
  StrCmp "$INSTDIR" "$0\" invalid
  Goto check
  invalid:
    MessageBox MB_ICONSTOP|MB_OK "请选择有效的安装目录。" /SD IDOK
    SetErrorLevel 2
    Abort
  check:
  ; 同一目录已有本应用的安装记录时允许覆盖升级；其他非空目录仍拒绝，保护已有数据。
  !insertmacro identify
  ReadRegStr $1 HKCU "${KEY}" "InstallLocation"
  StrCmp "$1" "$INSTDIR" done
  IfFileExists "$INSTDIR\*.*" 0 done
  FindFirst $0 $1 "$INSTDIR\*.*"
  loop:
    StrCmp $1 "" empty
    StrCmp $1 "." next
    StrCmp $1 ".." next
    FindClose $0
    MessageBox MB_ICONSTOP|MB_OK "目录中已有文件。请选择本应用的安装目录以更新，或选择空文件夹。" /SD IDOK
    SetErrorLevel 2
    Abort
  next:
    FindNext $0 $1
    Goto loop
  empty:
    FindClose $0
  done:
FunctionEnd

Function CheckRunning
  retry:
    nsProcess::_FindProcess "${EXE}"
    Pop $0
    StrCmp $0 603 done
    StrCmp $0 0 running
    MessageBox MB_ICONSTOP|MB_RETRYCANCEL "无法检查 ${PRODUCT_NAME} 的运行状态（错误码 $0）。" /SD IDCANCEL IDRETRY retry
    Goto cancel
  running:
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "${PRODUCT_NAME} 正在运行。请保存工作，从系统托盘退出程序，然后点击「重试」。" /SD IDCANCEL IDRETRY retry
  cancel:
    SetErrorLevel 2
    Abort
  done:
FunctionEnd

Function InstallPlugins
  SetDetailsPrint none
  File /oname=$PLUGINSDIR\plugins.txt "${PROJECT_DIR}\plugin-targets.txt"
  SetDetailsPrint both
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\plugins.txt" r
  IfErrors unreadable
  StrCpy $2 0
  loop:
    ClearErrors
    FileReadUTF16LE $0 $1
    IfErrors done
  trim:
    StrCpy $3 $1 1 -1
    StrCmp $3 "$\r" strip
    StrCmp $3 "$\n" strip printTarget
  strip:
    StrCpy $1 $1 -1
    Goto trim
  printTarget:
    StrCmp $1 "" loop
    DetailPrint "待安装插件：$1"
    IntOp $2 $2 + 1
    Goto loop
  done:
    FileClose $0
    ClearErrors
    StrCmp $2 0 empty
    DetailPrint "正在安装 $2 个插件…"
    ClearErrors
    ExecWait '"$INSTDIR\${EXE}" --install-plugins' $0
    IfErrors pluginFailed
    StrCmp $0 0 installed
  pluginFailed:
    ; 插件安装失败只告警，不阻塞安装流程：应用本体已安装完成，退出码保持成功。
    DetailPrint "警告：插件安装失败（退出码 $0），应用已安装。请检查插件源和启动日志，稍后重新安装本应用或重新打包修复插件。"
    Return
  installed:
    DetailPrint "插件安装完成（$2 个）。"
    Return
  empty:
    DetailPrint "未配置要安装的插件。"
    Return
  unreadable:
    DetailPrint "警告：无法读取待安装插件列表，已跳过插件安装。"
    Return
FunctionEnd

Section "Install"
  Call CheckRunning
  IfSilent 0 +2
  Call CheckDestination
  InitPluginsDir
  DetailPrint "正在从离线安装包中解压应用文件…"
  SetDetailsPrint none
  SetCompress off
  File /oname=$PLUGINSDIR\app.7z "${APP_64}"
  !include "${PROJECT_DIR}\base.nsh"
  SetCompress auto
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors fail
  SetDetailsPrint both
  DetailPrint "正在安装到 $INSTDIR"
  !insertmacro identify
  ReadRegStr $0 HKCU "${KEY}" "DisplayVersion"
  StrCmp $0 "" fresh
  DetailPrint "检测到已安装版本 $0，正在升级到 ${VERSION}。"
  Goto versionDone
  fresh:
  DetailPrint "正在安装 ${PRODUCT_NAME} ${VERSION}"
  versionDone:
  ; 首次安装时 ReadRegStr 找不到 DisplayVersion 会置错，不能带入解压结果。
  ClearErrors
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  IfErrors fail
  Nsis7z::Extract "$PLUGINSDIR\shell.7z"
  IfErrors fail
  Nsis7z::Extract "$PLUGINSDIR\runtime.7z"
  IfErrors fail
  Nsis7z::Extract "$PLUGINSDIR\base.7z"
  IfErrors fail
  IfFileExists "$INSTDIR\resources\dsh.asar" 0 fail
  IfFileExists "$INSTDIR\${EXE}" 0 fail
  IfFileExists "$INSTDIR\resources\runtime\primary-runtime\runtime.json" 0 fail
  IfFileExists "$INSTDIR\resources\app.asar" 0 fail
  IfFileExists "$INSTDIR\resources\runtime\cli\plugin-launcher.js" 0 fail
  WriteUninstaller "$INSTDIR\${UNEXE}"
  IfErrors fail
  WriteRegStr HKCU "${KEY}" "DisplayName" "${PRODUCT_NAME} (离线版 $R9)"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${KEY}" "UninstallString" '$\"$INSTDIR\${UNEXE}$\"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  Call InstallPlugins
  StrCmp $desktopChoice 1 0 menu
  IfFileExists "$DESKTOP\${PRODUCT_NAME}.lnk" menu
  ClearErrors
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE}"
  IfErrors menu
  WriteRegDWORD HKCU "${KEY}" "DesktopLink" 1
  WinShell::SetLnkAUMI "$DESKTOP\${PRODUCT_NAME}.lnk" "${APP_ID}"
  menu:
  StrCmp $menuChoice 1 0 success
  IfFileExists "$SMPROGRAMS\${PRODUCT_NAME}.lnk" success
  ClearErrors
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE}"
  IfErrors success
  WriteRegDWORD HKCU "${KEY}" "MenuLink" 1
  WinShell::SetLnkAUMI "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "${APP_ID}"
  success:
    SetErrorLevel 0
    Goto done
  fail:
    MessageBox MB_ICONSTOP|MB_OK "安装失败，请检查目录权限和磁盘空间。" /SD IDOK
    SetErrorLevel 1
    Abort
  done:
SectionEnd

Section "Uninstall"
  !insertmacro identify
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" +2
  Abort
  InitPluginsDir
  SetOutPath "$TEMP"
  StrCpy $4 "$TEMP\dsh-uninstall-$R9.log"
  System::Call 'kernel32::GetTickCount() i.r6'
  DetailPrint "正在检查本目录的应用和后台服务…"
  System::Call 'kernel32::SetEnvironmentVariableW(w "DSH_UNINSTALL_ROOT", w "$INSTDIR") i.r0'
  StrCmp $0 0 fail
  ; 通过本目录的 Electron 单实例通道通知托盘退出，不按名称强杀其他安装。
  StrCpy $5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$WINDIR\SysNative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
  StrCpy $5 "$WINDIR\SysNative\WindowsPowerShell\v1.0\powershell.exe"
  nsExec::ExecToLog /TIMEOUT=20000 '"$5" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = $\'Stop$\'; $$root = $$env:DSH_UNINSTALL_ROOT; $$exe = Join-Path $$root $\'DeepSeek Harness.exe$\'; $$node = Join-Path $$root $\'resources\runtime\primary-runtime\dependencies\node\bin\node.exe$\'; $$running = @(Get-Process | Where-Object { $$_.Path -in $$exe,$$node }); if ($$running.Path -contains $$exe) { Start-Process -FilePath $$exe -ArgumentList $\'--quit-for-uninstall$\' }; foreach ($$p in $$running) { if (!$$p.WaitForExit(8000)) { exit 2 } }; exit 0"'
  Pop $0
  StrCmp $0 "0" ready
  MessageBox MB_ICONSTOP|MB_OK "无法确认应用已退出。请从托盘退出本目录的 DeepSeek Harness 并关闭相关服务后重试。错误码 $0" /SD IDOK
  SetErrorLevel 2
  Abort
  ready:
  DetailPrint "正在清理已安装的文件，日志位于 $4"
  File /oname=$PLUGINSDIR\files.txt "${PROJECT_DIR}\installed-files.txt"
  File /oname=$PLUGINSDIR\cleanup.cjs "${PROJECT_DIR}\cleanup.cjs"
  IfFileExists "$INSTDIR\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" 0 fallback
  CopyFiles /SILENT "$INSTDIR\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" "$PLUGINSDIR"
  IfFileExists "$PLUGINSDIR\node.exe" 0 fallback
  System::Call 'kernel32::SetEnvironmentVariableW(w "UV_THREADPOOL_SIZE", w "16")'
  nsExec::ExecToLog '"$PLUGINSDIR\node.exe" "$PLUGINSDIR\cleanup.cjs" "$INSTDIR" "$4"'
  Pop $0
  StrCmp $0 "0" cleaned
  StrCmp $0 "error" fallback fail
  fallback:
  DetailPrint "Node 不可用，使用清单逐项清理…"
  StrCpy $7 0
  SetDetailsPrint none
  ClearErrors
  FileOpen $1 "$PLUGINSDIR\files.txt" r
  IfErrors fail
  loop:
    ClearErrors
    FileReadUTF16LE $1 $2
    IfErrors done
    IntOp $7 $7 + 1
    IntOp $0 $7 % 1000
    ${If} $0 == 0
      SetDetailsPrint both
      DetailPrint "已读取 $7 条清单记录"
      SetDetailsPrint none
    ${EndIf}
    StrCpy $3 $2 1
    StrCpy $2 $2 -2
    StrCpy $2 $2 "" 1
    StrCmp $3 "D" dir
    Delete "$INSTDIR\$2"
    IfFileExists "$INSTDIR\$2" fallbackFailed
    Goto loop
  dir:
    RMDir "$INSTDIR\$2"
    Goto loop
  fallbackFailed:
    FileClose $1
    Goto fail
  done:
    FileClose $1
  cleaned:
    SetDetailsPrint both
    StrCpy $5 "success"
    Call un.LogElapsed
    ReadRegDWORD $0 HKCU "${KEY}" "DesktopLink"
    StrCmp $0 1 0 +2
    Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
    ReadRegDWORD $0 HKCU "${KEY}" "MenuLink"
    StrCmp $0 1 0 +2
    Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
    DeleteRegKey HKCU "${KEY}"
    Delete "$INSTDIR\${UNEXE}"
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
    Goto finish
  fail:
    SetDetailsPrint both
    StrCpy $5 "failed"
    Call un.LogElapsed
    MessageBox MB_ICONSTOP|MB_OK "卸载未完成，请关闭占用文件的程序后重试。清理日志 $4" /SD IDOK
    SetErrorLevel 1
    Abort
  finish:
SectionEnd

Function un.LogElapsed
  System::Call 'kernel32::GetTickCount() i.r0'
  IntOp $0 $0 - $6
  DetailPrint "清理耗时 $0 ms"
  FileOpen $1 "$4" a
  IfErrors done
  FileSeek $1 0 END
  FileWrite $1 "Uninstall $5, elapsed $0 ms$\r$\n"
  FileClose $1
  done:
FunctionEnd
