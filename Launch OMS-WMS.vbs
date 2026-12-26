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
    MsgBox "Could not start OMS-WMS. Check that Node.js is installed and available on PATH.", vbCritical, "OMS-WMS"
ElseIf result <> 0 Then
    MsgBox "OMS-WMS could not start. Close any old OMS-WMS windows and try again. If this is the first launch, open Launch Backend.cmd once to create the administrator account, then launch OMS-WMS again.", vbCritical, "OMS-WMS"
End If
