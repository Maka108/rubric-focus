param([string]$Title = 'Focus', [string]$Body = '', [string]$Launch = '')
# Windows toast. Falls back to a tray balloon if toasts are unavailable.
$esc = { param($s) [System.Security.SecurityElement]::Escape($s) }
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $t = & $esc $Title; $b = & $esc $Body
  if ($Launch) { $l = & $esc $Launch; $root = "<toast activationType=`"protocol`" launch=`"$l`">" } else { $root = '<toast>' }
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml("$root<visual><binding template=`"ToastGeneric`"><text>$t</text><text>$b</text></binding></visual><audio src=`"ms-winsoundevent:Notification.Reminder`"/></toast>")
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::Information
  $n.Visible = $true
  $n.ShowBalloonTip(8000, $Title, $Body, 'Info')
  Start-Sleep -Seconds 9
  $n.Dispose()
}
