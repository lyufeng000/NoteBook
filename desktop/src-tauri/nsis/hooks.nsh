; NoteBook Windows NSIS Installer Hooks
; Ensures self-contained portable directory layout next to the executable
; without writing runtime data or WebView2 cache into C:\Users\<user>\AppData\Local.

!define MUI_DIRECTORYPAGE_TEXT_TOP "NoteBook 采用同目录自包含便携设计（笔记库 data/notebook.nb、配置与 WebView2 缓存均位于所选安装目录内，不写入 C 盘 AppData）。建议选择具备普通写权限的目录（如 D:\NoteBook），避开只读的 Program Files。"

!macro NB_STOP_TARGET_CLI
  ; Stop only nb.exe processes running from the exact target install directory ($INSTDIR\nb.exe),
  ; leaving any unrelated nb.exe binaries in other directories untouched.
  System::Call 'Kernel32::SetEnvironmentVariable(t "NB_TARGET_DIR", t "$INSTDIR")'
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$dir = $$env:NB_TARGET_DIR; if (-not [string]::IsNullOrWhiteSpace($$dir)) { $$target = [System.IO.Path]::GetFullPath((Join-Path $$dir ''nb.exe'')); $$procs = @(Get-CimInstance Win32_Process -Filter \"Name=''nb.exe''\" -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and ([System.IO.Path]::GetFullPath($$_.ExecutablePath) -ieq $$target) }); foreach ($$p in $$procs) { try { $$proc = Get-Process -Id $$p.ProcessId -ErrorAction Stop; if (-not $$proc.HasExited) { $$null = $$proc.CloseMainWindow(); if (-not $$proc.WaitForExit(1500)) { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue } } } catch { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue } } }"'
  Pop $0
  Pop $1
  System::Call 'Kernel32::SetEnvironmentVariable(t "NB_TARGET_DIR", i 0)'
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Guard against installing into read-only Program Files when running in user-writable portable mode
  ; (checked BEFORE stopping any processes so an aborted install never touches running binaries)
  StrCpy $0 "$INSTDIR" 16
  ${If} $0 == "C:\Program Files"
    MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
    ${If} ${Silent}
      SetErrorLevel 5
    ${EndIf}
    Quit
  ${EndIf}
  StrLen $1 "$PROGRAMFILES"
  ${If} $1 > 0
    StrCpy $0 "$INSTDIR" $1
    ${If} $0 == "$PROGRAMFILES"
      MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
      ${If} ${Silent}
        SetErrorLevel 5
      ${EndIf}
      Quit
    ${EndIf}
  ${EndIf}
  StrLen $1 "$PROGRAMFILES64"
  ${If} $1 > 0
    StrCpy $0 "$INSTDIR" $1
    ${If} $0 == "$PROGRAMFILES64"
      MessageBox MB_ICONEXCLAMATION|MB_OK "NoteBook 采用同目录自包含便携存储（data/ 与 cache/webview/ 均位于安装目录内）。请选择具备普通写权限的目录（如 D:\NoteBook），避免安装到只读的 Program Files。"
      ${If} ${Silent}
        SetErrorLevel 5
      ${EndIf}
      Quit
    ${EndIf}
  ${EndIf}

  ; Stop any lingering nb.exe inside $INSTDIR only so upgrade never fails on locked binary
  !insertmacro NB_STOP_TARGET_CLI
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

  ; Notify Windows Shell to refresh icon cache for the upgraded binary and shortcuts
  ; so Explorer / taskbar displays the new icon immediately without restarting explorer.exe
  System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$INSTDIR\${MAINBINARYNAME}.exe", p 0)'
  ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$SMPROGRAMS\${PRODUCTNAME}.lnk", p 0)'
  ${EndIf}
  ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$DESKTOP\${PRODUCTNAME}.lnk", p 0)'
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x0000, p 0, p 0)'

  ; Trigger Windows icon cache refresh silently via GUI subsystem utility ie4uinit.exe (WOW64-safe)
  ${If} ${FileExists} "$WINDIR\Sysnative\ie4uinit.exe"
    ExecWait '"$WINDIR\Sysnative\ie4uinit.exe" -show'
  ${ElseIf} ${FileExists} "$SYSDIR\ie4uinit.exe"
    ExecWait '"$SYSDIR\ie4uinit.exe" -show'
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Clean up bundled CLI sidecar and WebView2 runtime cache on uninstall (user data/ directory is preserved)
  !insertmacro NB_STOP_TARGET_CLI
  Delete "$INSTDIR\nb.exe"
  RMDir /r "$INSTDIR\cache\webview"
  RMDir "$INSTDIR\cache"
!macroend