Option Explicit

Dim fso, shell, scriptDir, nodeScript, cmd, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeScript = fso.BuildPath(scriptDir, "launch-stirling.mjs")

cmd = "node.exe """ & nodeScript & """"
For i = 0 To WScript.Arguments.Count - 1
    cmd = cmd & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next

Dim exitCode
exitCode = shell.Run(cmd, 0, True)
If exitCode = 42 Then
    If Not shell.AppActivate("Stirling PDF") Then
        shell.AppActivate "Stirling"
    End If
End If
