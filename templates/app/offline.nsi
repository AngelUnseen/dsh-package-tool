!include "MUI2.nsh"
!include "LogicLib.nsh"
Name "${PRODUCT_NAME}"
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
Page custom ChooseFolder CheckDestination
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  StrCmp $INSTDIR "" 0 +2
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
FunctionEnd

; 浏览时选择父目录，编辑框总是显示最终安装路径。静默安装 /D 保留精确路径。
Function ChooseFolder
  !insertmacro MUI_HEADER_TEXT "选择安装位置" "选择父文件夹后，将自动补全 DeepSeek Harness 目录。"
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 error 0 +2
  Abort
  ${NSD_CreateLabel} 0 10u 100% 22u "安装程序已包含离线运行所需的文件。请选择空目录，已有安装将保留。"
  Pop $0
  ${NSD_CreateLabel} 0 44u 100% 12u "实际安装路径"
  Pop $0
  ${NSD_CreateDirRequest} 0 59u 77% 14u "$INSTDIR"
  Pop $destination
  ${NSD_CreateBrowseButton} 79% 58u 21% 16u "浏览…"
  Pop $browse
  ${NSD_OnClick} $browse BrowseParent
  ${NSD_CreateLabel} 0 90u 100% 24u "也可以直接编辑上面的路径，安装器不会再次追加文件夹名称。"
  Pop $0
  nsDialogs::Show
FunctionEnd

Function BrowseParent
  Pop $0
  ${NSD_GetText} $destination $1
  ${GetParent} "$1" $2
  nsDialogs::SelectFolderDialog "选择安装位置" "$2"
  Pop $1
  StrCmp $1 error done
  StrCmp $1 "" done
  ${GetFileName} "$1" $2
  StrCmp $2 "${PRODUCT_NAME}" selected
  GetFullPathName $1 "$1\${PRODUCT_NAME}"
  selected:
    ${NSD_SetText} $destination "$1"
  done:
FunctionEnd

Function CheckDestination
  IfSilent validate
  ${NSD_GetText} $destination $INSTDIR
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
  IfFileExists "$INSTDIR\*.*" 0 done
  FindFirst $0 $1 "$INSTDIR\*.*"
  loop:
    StrCmp $1 "" empty
    StrCmp $1 "." next
    StrCmp $1 ".." next
    FindClose $0
    MessageBox MB_ICONSTOP|MB_OK "目录中已有文件。为保护已有数据，请选择空文件夹。" /SD IDOK
    SetErrorLevel 2
    Abort
  next:
    FindNext $0 $1
    Goto loop
  empty:
    FindClose $0
  done:
FunctionEnd

!macro identify
  ${StdUtils.HashText} $R8 "SHA2-256" "$INSTDIR"
  StrCpy $R9 $R8 8
  SetShellVarContext current
  SetRegView 64
!macroend

Section "Install"
  IfSilent 0 +2
  Call CheckDestination
  InitPluginsDir
  DetailPrint "正在从离线安装包中解压应用文件…"
  SetDetailsPrint none
  SetCompress off
  File /oname=$PLUGINSDIR\app.7z "${APP_64}"
  SetCompress auto
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors fail
  SetDetailsPrint both
  DetailPrint "正在安装到 $INSTDIR"
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  IfErrors fail
  IfFileExists "$INSTDIR\${EXE}" 0 fail
  IfFileExists "$INSTDIR\resources\runtime\primary-runtime\runtime.json" 0 fail
  IfFileExists "$INSTDIR\resources\app.asar.unpacked\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js" 0 fail
  WriteUninstaller "$INSTDIR\${UNEXE}"
  IfErrors fail
  !insertmacro identify
  WriteRegStr HKCU "${KEY}" "DisplayName" "${PRODUCT_NAME} (离线版 $R9)"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${KEY}" "UninstallString" '$\"$INSTDIR\${UNEXE}$\"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  StrCpy $0 "${PRODUCT_NAME}"
  IfFileExists "$DESKTOP\$0.lnk" suffix
  IfFileExists "$SMPROGRAMS\$0.lnk" 0 links
  suffix:
    StrCpy $0 "${PRODUCT_NAME} (离线版 $R9)"
  links:
    WriteRegStr HKCU "${KEY}" "Shortcut" "$0"
    CreateShortCut "$DESKTOP\$0.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
    WinShell::SetLnkAUMI "$DESKTOP\$0.lnk" "${APP_ID}"
    CreateShortCut "$SMPROGRAMS\$0.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
    WinShell::SetLnkAUMI "$SMPROGRAMS\$0.lnk" "${APP_ID}"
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
  File /oname=$PLUGINSDIR\files.txt "${PROJECT_DIR}\installed-files.txt"
  FileOpen $1 "$PLUGINSDIR\files.txt" r
  IfErrors fail
  loop:
    ClearErrors
    FileReadUTF16LE $1 $2
    IfErrors done
    StrCpy $3 $2 1
    StrCpy $2 $2 -2
    StrCpy $2 $2 "" 1
    StrCmp $3 "D" dir
    Delete "$INSTDIR\$2"
    Goto loop
  dir:
    RMDir "$INSTDIR\$2"
    Goto loop
  done:
    FileClose $1
    ReadRegStr $0 HKCU "${KEY}" "Shortcut"
    StrCmp $0 "${PRODUCT_NAME}" links
    StrCmp $0 "${PRODUCT_NAME} (离线版 $R9)" links skip
  links:
    Delete "$DESKTOP\$0.lnk"
    Delete "$SMPROGRAMS\$0.lnk"
  skip:
    DeleteRegKey HKCU "${KEY}"
    Delete "$INSTDIR\${UNEXE}"
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
    Goto finish
  fail:
    SetErrorLevel 1
    Abort
  finish:
SectionEnd
