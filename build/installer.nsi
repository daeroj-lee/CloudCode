Unicode true
!include "MUI2.nsh"

!ifndef SOURCE_DIR
  !error "SOURCE_DIR is required"
!endif
!ifndef OUTPUT_FILE
  !error "OUTPUT_FILE is required"
!endif

Name "CloudCode Local"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\CloudCode Local"
InstallDirRegKey HKCU "Software\CloudCode Local" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
!ifndef PRODUCT_VERSION
  !error "PRODUCT_VERSION is required"
!endif

VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "CloudCode Local"
VIAddVersionKey /LANG=1033 "FileDescription" "CloudCode Local Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "CloudCode"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\CloudCode Local.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start CloudCode Local"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "CloudCode Local" SEC_APP
  SetShellVarContext current
  RMDir /r "$INSTDIR"
  IfErrors 0 +2
    Abort "CloudCode Local is still running or the previous installation cannot be replaced. Close the app and run this installer again."
  SetOutPath "$INSTDIR"
  SetOverwrite on
  ClearErrors
  File /r "${SOURCE_DIR}\*.*"
  IfErrors 0 +2
    Abort "CloudCode Local files could not be installed. Close the app and run this installer again."
  WriteUninstaller "$INSTDIR\Uninstall CloudCode Local.exe"
  WriteRegStr HKCU "Software\CloudCode Local" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "DisplayName" "CloudCode Local ${PRODUCT_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "Publisher" "CloudCode"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "DisplayIcon" "$INSTDIR\CloudCode Local.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "UninstallString" "$\"$INSTDIR\Uninstall CloudCode Local.exe$\""
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local" "NoRepair" 1
  CreateDirectory "$SMPROGRAMS\CloudCode Local"
  CreateShortcut "$SMPROGRAMS\CloudCode Local\CloudCode Local.lnk" "$INSTDIR\CloudCode Local.exe"
  CreateShortcut "$DESKTOP\CloudCode Local.lnk" "$INSTDIR\CloudCode Local.exe"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\CloudCode Local.lnk"
  Delete "$SMPROGRAMS\CloudCode Local\CloudCode Local.lnk"
  RMDir "$SMPROGRAMS\CloudCode Local"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudCode Local"
  DeleteRegKey HKCU "Software\CloudCode Local"
  RMDir /r "$INSTDIR"
SectionEnd
