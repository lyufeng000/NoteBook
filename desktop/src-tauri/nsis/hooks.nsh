; NoteBook Windows NSIS Installer Hooks
; Ensures self-contained portable directory layout next to the executable
; without writing runtime data or WebView2 cache into C:\Users\<user>\AppData\Local.

!define MUI_DIRECTORYPAGE_TEXT_TOP "NoteBook 采用同目录自包含便携设计（笔记库 data/notebook.nb、配置与 WebView2 缓存均位于所选安装目录内，不写入 C 盘 AppData）。建议选择具备普通写权限的目录（如 D:\NoteBook），避开只读的 Program Files。"

!macro NSIS_HOOK_PREINSTALL
  ; Guard against installing into read-only Program Files when running in user-writable portable mode
  StrCpy $0 "$INSTDIR" 16
  ${If} $0 == "C:\Program Files"
    MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
    Abort
  ${EndIf}
  StrLen $1 "$PROGRAMFILES"
  ${If} $1 > 0
    StrCpy $0 "$INSTDIR" $1
    ${If} $0 == "$PROGRAMFILES"
      MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
      Abort
    ${EndIf}
  ${EndIf}
  StrLen $1 "$PROGRAMFILES64"
  ${If} $1 > 0
    StrCpy $0 "$INSTDIR" $1
    ${If} $0 == "$PROGRAMFILES64"
      MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Bundle/upgrade nb.exe CLI sidecar right next to NoteBook.exe (generated into gen/sidecars.nsh by stage-sidecars.ps1)
  SetOutPath "$INSTDIR"
  SetOverwrite on
  !include "${TAURIDIR}\gen\sidecars.nsh"

  ; Pre-create portable data and WebView2 cache directories inside the user-selected install path
  ; (CreateDirectory is a no-op if already present, preserving user data/notebook.nb & data/config.json on upgrade)
  CreateDirectory "$INSTDIR\data"
  CreateDirectory "$INSTDIR\cache"
  CreateDirectory "$INSTDIR\cache\webview"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Clean up bundled CLI sidecar on uninstall (user data/ directory is preserved unless explicitly removed)
  Delete "$INSTDIR\nb.exe"
!macroend