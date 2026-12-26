Option Explicit
Dim files, shell, folder, command, result
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = folder
command = "node.exe " & Chr(34) & files.BuildPath(folder, "launch.mjs") & Chr(34)
On Error Resume Next
result = shell.Run(command, 0, True)
If Err.Number <> 0 Then
  MsgBox "Could not start Warehouse Studio. Check that Node.js is available on PATH.", vbCritical, "Warehouse Studio"
ElseIf result <> 0 Then
  MsgBox "Could not start Warehouse Studio on port 5173. Run npm start from OMS-WMS to check the server.", vbCritical, "Warehouse Studio"
End If
