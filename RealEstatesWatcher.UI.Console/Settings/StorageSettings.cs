using RealEstatesWatcher.Tools.Attributes;

namespace RealEstatesWatcher.UI.Console.Settings;

[SettingsSectionKey("storage")]
public record StorageSettings
{
    [SettingsKey("enabled")]
    public bool Enabled { get; init; }

    [SettingsKey("provider")]
    public StorageProvider? Provider { get; init; }

    internal string? RawProvider { get; init; }

    [SettingsKey("path")]
    public string? Path { get; init; }
}
