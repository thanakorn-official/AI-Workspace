# Fills in the system's Open, Save or folder dialog that process $ProcessId is showing: puts $Path in the
# file name box and presses the dialog's Open/Save button. Used by the end-to-end test.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Path,
  [int]$Seconds = 30
)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class FileDialog {
  delegate bool EnumProc(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog, int id);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, string l);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

  static string ClassOf(IntPtr window) {
    var name = new StringBuilder(64);
    GetClassName(window, name, name.Capacity);
    return name.ToString();
  }

  // Returns "filled", or null when the process shows no file dialog yet.
  public static string Fill(uint process, string path) {
    var dialogs = new List<IntPtr>();
    EnumWindows((window, _) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner == process && IsWindowVisible(window) && ClassOf(window) == "#32770") dialogs.Add(window);
      return true;
    }, IntPtr.Zero);
    foreach (var dialog in dialogs) {
      IntPtr box = IntPtr.Zero;
      EnumChildWindows(dialog, (child, _) => {
        // The file name box: 1001 in a Save dialog, 1148 in an Open dialog. 1152 is the folder dialog's
        // only one, but another dialog may have it beside its own.
        int id = GetDlgCtrlID(child);
        if (ClassOf(child) != "Edit" || !IsWindowVisible(child)) return true;
        if (id == 1001 || id == 1148) { box = child; return false; }
        if (id == 1152) box = child;
        return true;
      }, IntPtr.Zero);
      IntPtr button = GetDlgItem(dialog, 1);
      if (box == IntPtr.Zero || button == IntPtr.Zero) continue;
      // As if it were typed over what is there: some versions of Windows keep the suggested name when the
      // text is only set.
      SendMessage(box, 0x00B1 /* EM_SETSEL */, IntPtr.Zero, new IntPtr(-1));
      SendMessage(box, 0x00C2 /* EM_REPLACESEL */, new IntPtr(1), path);
      PostMessage(button, 0x00F5 /* BM_CLICK */, IntPtr.Zero, IntPtr.Zero);
      return "filled";
    }
    return null;
  }
}
'@

$deadline = (Get-Date).AddSeconds($Seconds)
while ((Get-Date) -lt $deadline) {
  $result = [FileDialog]::Fill([uint32]$ProcessId, $Path)
  if ($result) {
    Write-Output $result
    exit 0
  }
  Start-Sleep -Milliseconds 300
}
Write-Output 'no dialog'
exit 1
