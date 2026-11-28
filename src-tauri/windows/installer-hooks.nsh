!macro NSIS_HOOK_PREINSTALL
  ; Automatically run in silent/passive mode like Google Chrome's installer (no Next/Next/Finish wizard)
  IfSilent +2
    SetSilent silent
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Launch MedVix automatically right after installation completes
  Exec '"$INSTDIR\medvix.exe"'
!macroend