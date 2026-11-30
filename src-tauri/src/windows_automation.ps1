param($request)
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if ($null -eq $request) { $request = [Console]::In.ReadToEnd() | ConvertFrom-Json }
    $a = $request.args
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICloudCodeDesktopManager {
    void IsWindowOnCurrentVirtualDesktop(IntPtr window, [MarshalAs(UnmanagedType.Bool)] out bool current);
    void GetWindowDesktopId(IntPtr window, out Guid desktopId);
}
public static class CloudCodeWindow {
    public static object DesktopStatus(IntPtr window) {
        var type = Type.GetTypeFromCLSID(new Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A"), true);
        var manager = (ICloudCodeDesktopManager)Activator.CreateInstance(type);
        try {
            Guid desktop;
            bool current;
            manager.GetWindowDesktopId(window, out desktop);
            manager.IsWindowOnCurrentVirtualDesktop(window, out current);
            return new { desktopId = desktop.ToString(), current };
        } finally { Marshal.ReleaseComObject(manager); }
    }
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    public static void DesktopShortcut(byte key, bool control) {
        keybd_event(0x5b, 0, 0, UIntPtr.Zero);
        if (control) keybd_event(0x11, 0, 0, UIntPtr.Zero);
        try {
            keybd_event(key, 0, 0, UIntPtr.Zero);
            keybd_event(key, 0, 2, UIntPtr.Zero);
        } finally {
            if (control) keybd_event(0x11, 0, 2, UIntPtr.Zero);
            keybd_event(0x5b, 0, 2, UIntPtr.Zero);
        }
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
}
"@
    $elementType = [System.Windows.Automation.AutomationElement]
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $root = $elementType::RootElement
    function Emit($value) { $value | ConvertTo-Json -Depth 6 -Compress }
    $desktopAction = $request.tool -eq 'vdm_tool' -and $a.action -ne 'status'
    if ($desktopAction -and $a.action -eq 'open') {
        [CloudCodeWindow]::DesktopShortcut(0x09,$false)
        Emit @{requested=$true}; exit
    }
    if ($desktopAction -and $a.action -eq 'create' -and !$a.ref) {
        [CloudCodeWindow]::DesktopShortcut(0x44,$true)
        Emit @{requested=$true}; exit
    }
    $namedSwitch = $desktopAction -and $a.action -eq 'switch' -and $null -ne $a.desktopName
    if ($namedSwitch -and ($null -ne $a.direction -or $null -ne $a.ref)) { throw 'Supply a desktop name by itself' }
    if ($desktopAction -and $a.action -eq 'switch' -and !$a.ref -and !$namedSwitch) {
        $key = switch ($a.direction) { 'left' {0x25} 'right' {0x27} default {throw 'Choose left or right'} }
        [CloudCodeWindow]::DesktopShortcut($key,$true)
        Emit @{requested=$true}; exit
    }
    if ($desktopAction -and ($namedSwitch -or $a.action -in @('inspect','rename')) -and !$a.ref) {
        $oldName = [string]$a.desktopName
        $newName = [string]$a.name
        if ($a.action -eq 'rename' -and ($oldName.Length -notin (1..80) -or $newName.Length -notin (1..80) -or $oldName -match '[\x00-\x1f]' -or $newName -match '[\x00-\x1f]')) { throw 'Provide the exact desktop name and a new name' }
        if ($namedSwitch -and ($oldName.Length -notin (1..80) -or $oldName -match '[\x00-\x1f]')) { throw 'Provide the exact desktop name' }
        Add-Type -AssemblyName System.Windows.Forms
        $raw = [System.Windows.Automation.TreeWalker]::RawViewWalker
        function CurrentTaskView {
            $handle = [CloudCodeWindow]::GetForegroundWindow()
            if ($handle -eq [IntPtr]::Zero) { return }
            $candidate = $elementType::FromHandle($handle)
            $settings = $candidate.Current
            if ($settings.ClassName -ne 'XamlExplorerHostIslandWindow' -or $settings.Name -ne 'Task View') { return }
            $shell = Get-Process -Id $settings.ProcessId
            if ($shell.Path -ine (Join-Path $env:SystemRoot 'explorer.exe')) { return }
            $candidate
        }
        $taskView = CurrentTaskView
        if (!$taskView) {
            [CloudCodeWindow]::DesktopShortcut(0x09,$false)
            for ($retry = 0; $retry -lt 12 -and !$taskView; $retry++) {
                Start-Sleep -Milliseconds 60
                $taskView = CurrentTaskView
            }
        }
        if (!$taskView) { throw 'Windows Task View is unavailable' }
        $taskHandle = [IntPtr]$taskView.Current.NativeWindowHandle
        function VerifyTaskView {
            if ([CloudCodeWindow]::GetForegroundWindow() -ne $taskHandle) { throw 'Task View lost focus' }
        }
        $list = $null
        for ($step = 0; $step -lt 12; $step++) {
            VerifyTaskView
            $focus = $elementType::FocusedElement
            if ($focus -and $focus.Current.ProcessId -eq $taskView.Current.ProcessId) {
                $parent = $raw.GetParent($focus)
                if ($parent -and $parent.Current.AutomationId -eq 'DesktopsList') { $list = $parent; break }
            }
            [System.Windows.Forms.SendKeys]::SendWait('{TAB}')
        }
        if (!$list) { throw 'Desktop list is not available' }
        $tiles = @()
        $tile = $raw.GetFirstChild($list)
        for ($count = 0; $tile -and $count -lt 40; $count++) {
            if ($tile.Current.ControlType -eq [System.Windows.Automation.ControlType]::ListItem) { $tiles += $tile }
            $tile = $raw.GetNextSibling($tile)
        }
        if ($tile) { throw 'Desktop list exceeds the inspection limit' }
        if ($a.action -eq 'inspect') {
            Emit @{desktops=@($tiles | ForEach-Object { $_.Current.Name })}; exit
        }
        $matchingTiles = @($tiles | Where-Object { $_.Current.Name -ceq $oldName })
        if ($matchingTiles.Count -ne 1) { throw 'Desktop name does not match exactly one desktop' }
        if (!$namedSwitch -and @($tiles | Where-Object { $_.Current.Name -ieq $newName }).Count -ne 0) { throw 'New desktop name is already in use' }
        $selectedTile = $matchingTiles[0]
        $selectedTile.SetFocus()
        VerifyTaskView
        if (!$elementType::FocusedElement.Equals($selectedTile)) { throw 'Desktop tile lost focus' }
        if ($namedSwitch) {
            if ($selectedTile.Current.Name -cne $oldName) { throw 'Desktop name changed before switching' }
            [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
            for ($retry = 0; $retry -lt 15; $retry++) {
                if ([CloudCodeWindow]::GetForegroundWindow() -ne $taskHandle) { Emit @{requested=$true;desktopName=$oldName}; exit }
                Start-Sleep -Milliseconds 60
            }
            throw 'Windows did not leave Task View after the switch request'
        }
        [System.Windows.Forms.SendKeys]::SendWait('{F2}')
        $editor = $elementType::FocusedElement
        if (!$editor -or $editor.Current.AutomationId -ne 'VirtualDesktopCustomNameBlock' -or $editor.Current.ControlType -ne [System.Windows.Automation.ControlType]::Edit -or $editor.Current.IsPassword) { throw 'The verified desktop name editor is unavailable' }
        $pattern = $editor.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        if ($pattern.Current.Value -cne $oldName) { throw 'Desktop name changed before approval could be applied' }
        $pattern.SetValue($newName)
        VerifyTaskView
        if (!$elementType::FocusedElement.Equals($editor)) { throw 'Desktop name editor lost focus' }
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        for ($retry = 0; $retry -lt 10; $retry++) {
            if ($selectedTile.Current.Name -ceq $newName) { Emit @{renamed=$true}; exit }
            Start-Sleep -Milliseconds 60
        }
        throw 'Windows did not confirm the new desktop name'
    }
    if ($request.tool -eq 'app_tool' -and $a.action -eq 'list') {
        $list = @()
        $window = $walker.GetFirstChild($root)
        while ($window -and $list.Count -lt 25) {
            $c = $window.Current
            if ($c.NativeWindowHandle -and $c.ProcessId -ne $request.owner -and !$c.IsOffscreen -and !$c.IsPassword -and $c.Name) {
                $list += @{window=$c.NativeWindowHandle;process=$c.ProcessId;name=$c.Name.Substring(0,[Math]::Min(100,$c.Name.Length))}
            }
            $window = $walker.GetNextSibling($window)
        }
        Emit @{windows=$list}; exit
    }
    if ($null -eq $a.window -or $null -eq $a.process -or [int]$a.window -eq 0) { throw 'Missing window identity' }
    $hwnd = [IntPtr][int]$a.window
    $window = $elementType::FromHandle($hwnd)
    if ($window.Current.ProcessId -eq $request.owner -or $window.Current.ProcessId -ne [int]$a.process -or $window.Current.NativeWindowHandle -ne [int]$a.window -or $window.Current.IsPassword -or !$walker.GetParent($window).Equals($root)) { throw 'Window changed' }
    if ($request.tool -eq 'vdm_tool' -and !$desktopAction) {
        $desktop = [CloudCodeWindow]::DesktopStatus($hwnd)
        Emit @{desktopId=$desktop.desktopId;current=$desktop.current}; exit
    }
    if ($desktopAction) {
        $shell = Get-Process -Id $window.Current.ProcessId
        if ($shell.Path -ine (Join-Path $env:SystemRoot 'explorer.exe') -or [CloudCodeWindow]::GetForegroundWindow() -ne $hwnd) { throw 'Task View must be in the foreground' }
        if ($window.Current.Name -ine 'Task View' -and $window.Current.AutomationId -notin @('TaskView','MultitaskingViewFrame') -and $window.Current.ClassName -notin @('TaskView','MultitaskingViewFrame')) { throw 'Task View was not recognized' }
    }
    if ($request.tool -eq 'app_tool') {
        switch ($a.action) {
            'switch' { if (![CloudCodeWindow]::SetForegroundWindow($hwnd)) { throw 'Windows denied activation' }; Emit @{ok=$true}; exit }
            'resize' {
                $width = [int]$a.width; $height = [int]$a.height
                if ($width -lt 320 -or $height -lt 240 -or $width -gt 3840 -or $height -gt 2160) { throw 'Invalid window size' }
                if (![CloudCodeWindow]::SetWindowPos($hwnd,[IntPtr]::Zero,0,0,$width,$height,22)) { throw 'Resize denied' }
                Emit @{ok=$true}; exit
            }
            'close' {
                $window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close()
                Emit @{ok=$true}; exit
            }
            'inspect' {}
            default { throw 'Unknown app action' }
        }
    }
    if ($request.tool -eq 'shortcut_tool') {
        if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd) { throw 'Target is not in the foreground' }
        $focused = $elementType::FocusedElement
        if (!$focused -or $focused.Current.IsPassword -or $focused.Current.ProcessId -ne [int]$a.process) { throw 'Unsafe focus' }
        $key = switch ($a.key) {'enter' {'{ENTER}'} 'escape' {'{ESC}'} 'tab' {'{TAB}'} 'shift-tab' {'+{TAB}'} default { throw 'Unsupported shortcut' }}
        Add-Type -AssemblyName System.Windows.Forms
        if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd) { throw 'Target focus changed' }
        [System.Windows.Forms.SendKeys]::SendWait($key)
        Emit @{ok=$true}; exit
    }
    $queue = [Collections.Generic.Queue[object]]::new()
    $queue.Enqueue($window)
    $entries = @()
    $seen = 0
    $selected = $null
    while ($queue.Count -and $seen -lt 120) {
        $entry = $queue.Dequeue()
        $seen++
        $c = $entry.Current
        if ($c.IsPassword -or $c.ProcessId -ne [int]$a.process) { continue }
        $ref = $entry.GetRuntimeId() -join '.'
        if ($request.tool -ne 'app_tool' -and $a.action -ne 'inspect' -and $ref -and $ref -ceq $a.ref) { $selected = $entry; break }
        if ($entries.Count -lt 35 -and !$c.IsOffscreen) {
            $entries += @{ref=$ref;name=$c.Name.Substring(0,[Math]::Min(110,$c.Name.Length));type=$c.ControlType.ProgrammaticName;enabled=$c.IsEnabled;automationId=$c.AutomationId}
        }
        $child = $walker.GetFirstChild($entry)
        while ($child -and $queue.Count + $seen -lt 120) {
            $queue.Enqueue($child)
            $child = $walker.GetNextSibling($child)
        }
    }
    if ($request.tool -eq 'app_tool' -or ($desktopAction -and $a.action -eq 'inspect')) { Emit @{elements=$entries;truncated=($seen -ge 120 -or $entries.Count -ge 35)}; exit }
    if (!$selected -or !$selected.Current.IsEnabled -or $selected.Current.IsOffscreen -or $selected.Current.IsPassword) { throw 'Stale or unavailable ref' }
    if ($desktopAction) {
        if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd) { throw 'Task View lost focus' }
        $control = $selected.Current
        switch ($a.action) {
            'create' {
                if ($control.ControlType -ne [System.Windows.Automation.ControlType]::Button -or ($control.Name -ine 'New desktop' -and $control.AutomationId -notin @('NewDesktopButton','AddDesktopButton'))) { throw 'Expected the New desktop button' }
                $selected.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            }
            'switch' {
                if ($control.ControlType.ProgrammaticName -notin @('ControlType.ListItem','ControlType.Button') -or $control.AutomationId -notmatch 'Desktop' -or $control.AutomationId -match 'Close|New|Add|Rename') { throw 'Expected a desktop tile' }
                $selected.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            }
            'rename' {
                if ($control.ControlType -ne [System.Windows.Automation.ControlType]::Edit -or !$control.HasKeyboardFocus -or ([string]$a.name).Length -notin (1..80) -or [string]$a.name -match '[\x00-\x1f]') { throw 'Expected the focused desktop name editor and a name up to 80 characters' }
                $selected.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue([string]$a.name)
                if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd -or !$selected.Current.HasKeyboardFocus) { throw 'Task View lost focus before commit' }
                Add-Type -AssemblyName System.Windows.Forms
                [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
            }
            default { throw 'Unknown desktop action' }
        }
        Emit @{requested=$true}; exit
    }
    switch ($request.tool) {
        'click_tool' {
            $pattern = $null
            if ($selected.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
            elseif ($selected.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
            elseif ($selected.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
            else { throw 'Control is not invokable, toggleable, or selectable' }
        }
        'type_tool' {
            if ($null -eq $a.text -or ([string]$a.text).Length -gt 2048) { throw 'Invalid field text' }
            $valuePattern = $null
            if ($selected.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePattern)) {
                $valuePattern.SetValue([string]$a.text)
            } else {
                if ($selected.Current.ControlType -ne [System.Windows.Automation.ControlType]::Document -or [string]$a.text -match '[\x00-\x1f\x7f]') { throw 'Use a writable field or single-line text editor' }
                Add-Type -AssemblyName System.Windows.Forms
                if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd) { [void][CloudCodeWindow]::SetForegroundWindow($hwnd) }
                $selected.SetFocus()
                function VerifyEditorFocus {
                    $focus = $elementType::FocusedElement
                    if ([CloudCodeWindow]::GetForegroundWindow() -ne $hwnd -or !$focus -or !$focus.Equals($selected) -or $focus.Current.IsPassword) { throw 'Editor focus changed' }
                }
                VerifyEditorFocus
                [System.Windows.Forms.SendKeys]::SendWait('^a')
                VerifyEditorFocus
                $keys = [regex]::Replace([string]$a.text, '[+^%~(){}\[\]]', { param($match) '{' + $match.Value + '}' })
                [System.Windows.Forms.SendKeys]::SendWait($keys)
            }
        }
        'scroll_tool' {
            $amount = switch ($a.direction) { 'up' {[System.Windows.Automation.ScrollAmount]::SmallDecrement} 'down' {[System.Windows.Automation.ScrollAmount]::SmallIncrement} default {throw 'Invalid direction'} }
            $selected.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern).Scroll([System.Windows.Automation.ScrollAmount]::NoAmount,$amount)
        }
        default { throw 'Unknown action' }
    }
    Emit @{ok=$true}
} catch {
    @{error='Windows could not complete the approved action. Check the window, element, and supported accessibility patterns, then inspect again.'} | ConvertTo-Json -Compress
}
