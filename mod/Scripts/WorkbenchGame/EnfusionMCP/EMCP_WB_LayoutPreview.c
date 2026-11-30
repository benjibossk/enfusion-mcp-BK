/**
 * EMCP_WB_LayoutPreview.c - Show a .layout (or open a menu) over the game view
 * so it can be screenshotted. Play mode only.
 *
 * Actions: show (layout path), menu (ChimeraMenuPreset name), clear
 * Called via NET API TCP protocol: APIFunc = "EMCP_WB_LayoutPreview"
 */

class EMCP_WB_LayoutPreviewRequest : JsonApiStruct
{
	string action;
	string path;

	void EMCP_WB_LayoutPreviewRequest()
	{
		RegV("action");
		RegV("path");
	}
}

class EMCP_WB_LayoutPreviewResponse : JsonApiStruct
{
	string status;
	string message;

	void EMCP_WB_LayoutPreviewResponse()
	{
		RegV("status");
		RegV("message");
	}
}

class EMCP_WB_LayoutPreview : NetApiHandler
{
	protected static ref array<Widget> s_aShown = {};

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_LayoutPreviewRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_LayoutPreviewRequest req = EMCP_WB_LayoutPreviewRequest.Cast(request);
		EMCP_WB_LayoutPreviewResponse resp = new EMCP_WB_LayoutPreviewResponse();

		ArmaReforgerScripted game = GetGame();
		if (!game || !game.GetWorkspace())
		{
			resp.status = "error";
			resp.message = "No game running: start play mode first";
			return resp;
		}

		if (req.action == "clear")
		{
			int n = 0;
			foreach (Widget w : s_aShown)
			{
				if (w)
				{
					w.RemoveFromHierarchy();
					n++;
				}
			}
			s_aShown.Clear();
			MenuManager mm = game.GetMenuManager();
			if (mm)
				mm.CloseAllMenus();
			resp.status = "ok";
			resp.message = "cleared " + n + " layout(s) and closed menus";
			return resp;
		}

		// play mode loads the world asynchronously: menus need it (PauseGame -> world)
		SCR_BaseGameMode gm = SCR_BaseGameMode.Cast(game.GetGameMode());
		if (!game.InPlayMode() || !game.GetWorld() || !gm || gm.GetState() != SCR_EGameModeState.GAME)
		{
			resp.status = "not_ready";
			resp.message = "game world not loaded yet";
			return resp;
		}

		if (req.path == "")
		{
			resp.status = "error";
			resp.message = "path required";
			return resp;
		}

		if (req.action == "show")
		{
			Widget w = game.GetWorkspace().CreateWidgets(req.path);
			if (!w)
			{
				resp.status = "error";
				resp.message = "CreateWidgets returned null for " + req.path;
				return resp;
			}
			s_aShown.Insert(w);
			resp.status = "ok";
			resp.message = "layout shown: " + req.path;
			return resp;
		}

		if (req.action == "menu")
		{
			int preset = typename.StringToEnum(ChimeraMenuPreset, req.path);
			if (preset < 0)
			{
				resp.status = "error";
				resp.message = "Unknown ChimeraMenuPreset: " + req.path;
				return resp;
			}
			MenuBase menu = game.GetMenuManager().OpenMenu(preset);
			resp.status = "ok";
			if (menu)
				resp.message = "menu opened: " + req.path;
			else
				resp.message = "OpenMenu returned null for " + req.path;
			return resp;
		}

		resp.status = "error";
		resp.message = "Unknown action: " + req.action + ". Valid: show, menu, clear";
		return resp;
	}
}
