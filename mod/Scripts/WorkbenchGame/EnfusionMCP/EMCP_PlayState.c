/**
 * EMCP_PlayState.c - Tracks play-in-editor state.
 *
 * WorldEditorAPI stays non-null during play-in-editor, so "API missing" is not a
 * reliable play signal. The engine notifies World Editor plugins instead.
 */
[WorkbenchPluginAttribute(name: "EMCP Play State", wbModules: {"WorldEditor"}, awesomeFontCode: 0xF04B)]
class EMCP_PlayStatePlugin : WorldEditorPlugin
{
	static bool s_bPlaying;
	static string s_sWorld;

	override void OnGameModeStarted(string worldName, string gameMode, bool playFromCameraPos, vector cameraPosition, vector cameraAngles)
	{
		s_bPlaying = true;
		s_sWorld = worldName;
	}

	override void OnGameModeEnded()
	{
		s_bPlaying = false;
	}

	//! True while play mode runs (plugin callback, or no editor API as fallback).
	static bool IsPlaying(WorldEditorAPI api)
	{
		return s_bPlaying || !api;
	}
}
