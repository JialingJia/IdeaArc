import json

references = ["""ID: openalex:W4415198690
Title: Rhetorical Strategies in AI
Authors: Liu et al., 2025
URL: https://openalex.org/W4415198690
Abstract: ..."""]

refs_structured = []
for ref_text in references:
    for paper in ref_text.split("\n\n---\n\n"):
        p_str = paper.strip()
        p_lines = p_str.split("\n")
        p_id, p_title, p_url, p_authors_str, p_year_str, p_venue = "", "", "", "", "", ""
        for line in p_lines:
            if line.startswith("ID: "):
                p_id = line[4:]
            elif line.startswith("Title: "):
                p_title = line[7:]
            elif line.startswith("URL: "):
                p_url = line[5:]
            elif line.startswith("Authors: "):
                p_authors_str = line[9:]
            elif line.startswith("Year: "):
                p_year_str = line[6:]
            elif line.startswith("Venue: "):
                p_venue = line[7:]
        if p_title:
            paper_id = p_id if p_id else (p_url.split("/")[-1] if p_url else p_title)
            p_authors = [a.strip() for a in p_authors_str.split(",")] if p_authors_str else []
            p_year = int(p_year_str) if p_year_str.isdigit() else None
            refs_structured.append({
                "paperId": paper_id,
                "title": p_title,
                "authors": p_authors,
                "year": p_year,
                "venue": p_venue or "OpenAlex",
                "url": p_url,
            })

print(json.dumps(refs_structured, indent=2))
