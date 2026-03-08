## Ideation canvas - general function
### Navigation:
- Drag the board to reposition the canvas
- Zoom in or out
### Editing:
- Double click the canvas start editing
### History tracking:
- Track AI and manual operations
- A floated tracker at the top-right angle of the canvas
- click to display operation timeline
- click a specific operation, canvas automatically allocates to the idea node
### Idea node:
- For each text-level operation, the idea node just updates
- For whole-idea level operation, the idea node creates a new idea node and show connection with the previous node
- Click the idea node dot could minimize / expand following idea node

## Idea-level operation - general scaffolding functions
### Text-level (highlight to apply):
- Distill: Extract underlying concepts
- Elevate: Abstract to higher-level themes
- Revise: Edit or delete content
### Whole-idea level (select the entire idea to apply):
- Reframe from different perspectives
- Elaborate with details
- Critique with criteria
- Associate other domain concepts
- Think outside the box

## Idea-level operation - specific scaffolding function with “productive friction”
All functions can be executed in two modes:
- Direct mode: immediate LLM response (single click)
- Friction mode: system prompts user active reflection before generating output
### Distill:
A pop-up modal:
- Q1: Suggest some sub-dimensional concepts related to this idea:
- user action: type answers
- user action: click "enter" to confirm
- user action: click outside to cancel
A pop-up modal:
- Provide AI-generated suggestions ("I help breakdown "your selected concept" into following sub-dimensions:)
- user action: select or edit AI-generated suggestions
- user action: click confirm
Idea update based on user selection
### Elevate:
A pop-up modal:
- Q1: Suggest some familiar overarching concepts that this idea connects to:
- user action: type answers
- user action: click "enter" to confirm
- user action: click outside to cancel
A pop-up modal:
- Provide AI-generated suggestions ("I help abstract “your selected concept” into following higher-level themes:")
- user action: select or edit AI-generated suggestions
- user action: click confirm
Idea update based on user selection
### Reframe:
A pop-up modal:
- Q1: Specify the research domain this idea currently aligns with:
- user action: type answers
- Q2: Suggest other possible research domains this idea could relate to:
- user action: click "enter" to confirm
- user action: click outside to cancel
A pop-up modal:
- Provide AI-generated suggestions ("I help explore several different reposition directions:")
- user action: select or edit AI-generated suggestions
- user action: click confirm
Idea update based on user selection
### Elaborate with details:
A pop-up modal:
- Q1: What prior work does this idea build on?
- user action: type answers and search for related work
- Q2: Briefly describe your motivation and why this idea could stand out.
- user action: click "enter" to confirm
- user action: click outside to cancel
AI elaborate idea with more details
### Critique with criteria:
A pop-up modal:
- Q1: Specify the criteria for critique.
- user action: type answers
- user action: click "enter" to confirm
- user action: click outside to cancel
A critique card appears with user-specified criteria:
- under each criteria, ask users to: Please describe what each criterion means:
- user action: type answers
- user action: click "provide critiques" to confirm
AI provides critiques based on user-specified criteria
### Associate other domain concepts:
A pop-up modal:
- Q1: Specify potential similar concepts from other fields or disciplines.
- user action: type answers
- user action: click "enter" to confirm
- user action: click outside to cancel
Follow-up AI dialogue (an AI-human conversation chat):
- AI could ask more questions to help users do associations, such as "What elements, mechanisms, or principles from these concepts could be applied to revise or strengthen the current idea?"
- user action: type answers to respond
- if user does not want to chat anymore, click "Stop chatting and start associated exploring"
AI updates the based on association
### Think outside the box:
A pop-up modal:
- Q1: What fundamental principles or rules does this idea embody?
- user action: type answers
- user action: click "enter" to confirm
- user action: click outside to cancel
Follow-up AI dialogue:
- AI could ask more questions to help users think outside the box, such as "Instead of ask do information agents support autonomy, should autonomy always be the goal in later-life health AI?"
- user action: type answers to respond
- if user does not want to chat anymore, click "Stop chatting and start outside-the-box thinking"
AI updates the based on outside-the-box thinking
### Cross-function capabilities
- Edit AI-generated responses
